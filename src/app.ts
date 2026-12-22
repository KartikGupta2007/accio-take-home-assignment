import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify, { type FastifyError, type FastifyRequest, LogController } from 'fastify'
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authRoutes } from './auth.ts'
import { config } from './config.ts'
import { isUnavailable, pool } from './db.ts'
import { delayRoutes } from './delays.ts'
import { dispatchRoutes } from './dispatch.ts'
import { AppError } from './errors.ts'
import { evalRoutes } from './eval.ts'
import { locationRoutes } from './locations.ts'
import { orderRoutes } from './orders.ts'
import { paymentRoutes } from './payments.ts'
import { impatientRedis, redis } from './redis.ts'
import { supportRoutes } from './support.ts'
import { TRACK_URL, trackingRoutes } from './tracking.ts'

export type App = Awaited<ReturnType<typeof createServer>>

const createServer = () =>
  Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      // The tracking URL can carry a token, so the query string is never logged.
      serializers: { req: (req) => ({ method: req.method, url: req.url?.split('?')[0] }) },
    },
    logController: new LogController({ disableRequestLogging: true }),
    // Trust only the hosting proxy directly in front of us, so a client cannot fake its IP address.
    trustProxy: (_address: string, hop: number) => hop === 0,
    bodyLimit: 64 * 1024,
    // Requests that Node cannot parse never become a request object.
    clientErrorHandler: (err: NodeJS.ErrnoException, socket) => {
      const [status, message] =
        err.code === 'HPE_HEADER_OVERFLOW' ? ['431 Request Header Fields Too Large', 'The request headers are too large'] : ['400 Bad Request', 'Malformed HTTP request']
      const body = JSON.stringify({ error: { code: 'BAD_REQUEST', message } })
      if (socket.writable) socket.write(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)
      socket.destroy(err)
    },
    // Broken URLs fail before routing, so the normal error handler never sees them.
    frameworkErrors: (err, _req, reply) => {
      reply.raw
        .writeHead(err.statusCode ?? 400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: 'BAD_REQUEST', message: err.message } }))
    },
  }).withTypeProvider<ZodTypeProvider>()

function bearer(req: FastifyRequest) {
  const header = req.headers.authorization
  if (header?.toLowerCase().startsWith('bearer ')) return header.slice(7)
  if (req.routeOptions.url === TRACK_URL) return (req.query as { token?: string }).token
}

export async function buildApp(): Promise<App> {
  const app = createServer()
  // Axios and others announce a content type on POST even without a body, which the parser would reject.
  app.addHook('onRequest', async (req) => {
    if (!Number(req.headers['content-length']) && !req.headers['transfer-encoding']) delete req.headers['content-type']
  })
  // Running requests may finish on shutdown. Their connections then turn idle and must not keep the process alive.
  app.addHook('preClose', async () => {
    const timer = setInterval(() => app.server.closeIdleConnections(), 100)
    app.server.once('close', () => clearInterval(timer))
  })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError)
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } })
    if ('validation' in err && err.validation)
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid ${err.validationContext ?? 'request'}`,
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      })
    if (isUnavailable(err))
      return reply.code(503).send({ error: { code: 'UNAVAILABLE', message: 'A database is busy or restarting. Try again in a few seconds.' } })
    // Postgres class 22: the value itself is unusable, for example text that contains a NUL character.
    if (err.code?.length === 5 && err.code.startsWith('22'))
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'A field contains an unsupported value' } })
    const status = 'statusCode' in err ? (err.statusCode ?? 500) : 500
    if (status === 429) return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: err.message } })
    if (status < 500) return reply.code(status).send({ error: { code: 'BAD_REQUEST', message: err.message } })
    req.log.error({ err, req }, 'request failed')
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } })
  })

  await app.register(jwt, { secret: config.JWT_SECRET, sign: { expiresIn: '1d' }, verify: { extractToken: bearer } })
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_PER_MIN,
    timeWindow: '1 minute',
    redis: impatientRedis,
    nameSpace: 'rate:',
    skipOnError: true,
    // Per user when the token is valid, so users behind one IP do not share a limit.
    keyGenerator: (req) => {
      try {
        return app.jwt.verify<{ sub: string }>(bearer(req) ?? '').sub
      } catch {
        return req.ip
      }
    },
  })
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Dispatch API',
        version: '1.0.0',
        description:
          'Real-time food delivery dispatch. Every error has the shape `{error: {code, message, details?}}`. ' +
          `Rate limits per user and minute: ${config.RATE_LIMIT_PER_MIN} requests, 600 new orders and 30 support questions, then 429.`,
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  })
  await app.register(swaggerUi, { routePrefix: '/docs' })

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}` } }),
  )
  app.get('/', { schema: { hide: true } }, (_, reply) => reply.redirect('/docs'))
  app.get(
    '/healthz',
    {
      config: { rateLimit: false },
      schema: { tags: ['ops'], security: [], summary: 'Checks Postgres and Redis', response: { 200: z.object({ ok: z.literal(true) }) } },
    },
    async () => {
      await Promise.all([pool.query('SELECT 1'), redis.ping()])
      return { ok: true as const }
    },
  )

  authRoutes(app)
  orderRoutes(app)
  trackingRoutes(app)
  locationRoutes(app)
  dispatchRoutes(app)
  paymentRoutes(app)
  supportRoutes(app)
  delayRoutes(app)
  if (config.EVAL_HOOKS) evalRoutes(app)
  return app
}
