import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { App } from './app.ts'
import { requireRole } from './auth.ts'
import { config } from './config.ts'
import { tx } from './db.ts'
import { AppError, errors, notFound } from './errors.ts'
import { orderFor } from './orders.ts'
import { announceOrder } from './redis.ts'
import { sign, signatureProblem } from './signature.ts'

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer
  }
}

const event = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({ order_id: z.uuid(), amount: z.number().min(0).max(1e9) }),
})

/** The event row and the payment commit together, so an event counts once or not at all. */
const applyPayment = (e: z.infer<typeof event>) =>
  tx(async (db) => {
    const { rows } = await db.query('SELECT total, status, payment_status FROM orders WHERE id = $1 FOR UPDATE', [
      e.data.order_id,
    ])
    const order = rows[0]
    if (!order) throw notFound('Order')
    const { rowCount: isNew } = await db.query(
      'INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [e.id, e.data.order_id, e.type, e.data.amount],
    )
    if (!isNew) return false
    // Throwing rolls the event row back, so a corrected event can still be processed.
    if (Math.round(e.data.amount * 100) !== Math.round(order.total * 100))
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The paid amount does not match the order total', {
        expected: order.total,
        received: e.data.amount,
      })
    if (order.payment_status === 'PENDING')
      await db.query('UPDATE orders SET payment_status = $2, paid_at = now() WHERE id = $1', [
        e.data.order_id,
        order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID',
      ])
    else console.warn(`payment event ${e.id} is a second payment for order ${e.data.order_id}`)
    return true
  })

export function paymentRoutes(app: App) {
  app.register(async (scope: App) => {
    // The signature covers the exact bytes, so they are kept next to the parsed body. The signature is what
    // proves a sender, so any content type is read as JSON.
    const parseJson = scope.getDefaultJsonParser('error', 'error')
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => {
      req.rawBody = body as Buffer
      parseJson(req, body.toString(), done)
    })

    scope.post(
      '/api/payments/webhook',
      {
        config: { rateLimit: false },
        // Runs before validation: an unsigned caller learns nothing about the expected body.
        preValidation: async (req, reply) => {
          const problem = signatureProblem(config.WEBHOOK_SECRET, req.rawBody ?? Buffer.alloc(0), req.headers['x-signature'])
          if (problem) throw new AppError(401, 'INVALID_SIGNATURE', problem)
          // Other events may have any shape. Without a 200 the provider would send them again and again.
          const type = (req.body as { type?: unknown } | null)?.type
          if (typeof type === 'string' && type !== 'payment.succeeded') return reply.send({ received: true, duplicate: false })
        },
        schema: {
          tags: ['payments'],
          security: [],
          summary: 'Signed payment webhook',
          description:
            'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
            'Signatures older than 5 minutes return 401. A repeated event id returns 200 with duplicate true and changes nothing.',
          headers: z.object({ 'x-signature': z.string().optional() }),
          body: event,
          response: { 200: z.object({ received: z.literal(true), duplicate: z.boolean() }), ...errors },
        },
      },
      async (req) => {
        if (req.body.type !== 'payment.succeeded') return { received: true as const, duplicate: false }
        const isNew = await applyPayment(req.body)
        if (isNew) await announceOrder(req.body.data.order_id)
        return { received: true as const, duplicate: !isNew }
      },
    )
  })

  if (!config.EVAL_HOOKS) return
  app.post(
    '/api/payments/mock',
    {
      onRequest: requireRole('customer'),
      schema: {
        tags: ['payments'],
        summary: 'Mock provider: pays your order by sending the signed webhook (needs EVAL_HOOKS)',
        body: z.object({ order_id: z.uuid() }),
        response: { 200: z.object({ event_id: z.string(), webhook_status: z.number() }), ...errors },
      },
    },
    async (req) => {
      const order = await orderFor(req.user, req.body.order_id)
      const id = `evt_${randomUUID()}`
      const payload = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } })
      const res = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': sign(config.WEBHOOK_SECRET, payload) },
        payload,
      })
      return { event_id: id, webhook_status: res.statusCode }
    },
  )
}
