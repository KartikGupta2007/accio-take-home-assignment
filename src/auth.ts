import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App } from './app.ts'
import { config } from './config.ts'
import { pool, tx } from './db.ts'
import { AppError, errors, forbidden } from './errors.ts'
import { latLng } from './geo.ts'

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin'
export type User = { sub: string; role: Role }

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: User
    user: User
  }
}

export const requireRole =
  (...roles: Role[]) =>
  async (req: FastifyRequest) => {
    try {
      await req.jwtVerify()
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid token')
    }
    if (!roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`)
  }

export const anyRole = requireRole('customer', 'restaurant', 'rider', 'admin')

const kdf = promisify<string, Buffer, number, Buffer>(scrypt)

async function hashPassword(password: string) {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${(await kdf(password, salt, 32)).toString('hex')}`
}

async function checkPassword(password: string, stored: string) {
  const [salt = '', hash = ''] = stored.split(':')
  return timingSafeEqual(await kdf(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'))
}

// Checked when the email is unknown, so that response time does not reveal which emails exist.
const DUMMY_HASH = await hashPassword(randomBytes(16).toString('hex'))

export async function ensureAdmin() {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash WHERE users.role = 'admin'`,
    [config.ADMIN_EMAIL.toLowerCase(), await hashPassword(config.ADMIN_PASSWORD)],
  )
}

const account = {
  name: z.string().trim().min(1).max(100),
  email: z.email().max(200).toLowerCase(),
  password: z.string().min(8).max(200),
}

const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...account }),
  z.object({
    role: z.literal('restaurant'),
    ...account,
    location: latLng,
    prep_minutes: z.number().int().min(1).max(120).default(15),
  }),
  z.object({ role: z.literal('rider'), ...account, capacity: z.number().int().min(1).max(5).default(2) }),
])

const session = z.object({ id: z.string(), role: z.string(), token: z.string() })
const strict = { rateLimit: { max: 60, timeWindow: '1 minute' } }

export function authRoutes(app: App) {
  app.post(
    '/api/auth/register',
    {
      config: strict,
      schema: {
        tags: ['auth'],
        security: [],
        summary: 'Create a customer, restaurant or rider account',
        body: registerBody,
        response: { 201: session, ...errors },
      },
    },
    async (req, reply) => {
      const body = req.body
      const hash = await hashPassword(body.password)
      const id = await tx(async (db) => {
        const { rows } = await db.query(
          `INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4)
           ON CONFLICT (email) DO NOTHING RETURNING id`,
          [body.role, body.name, body.email, hash],
        )
        if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'This email is already registered')
        const userId: string = rows[0].id
        if (body.role === 'restaurant')
          await db.query('INSERT INTO restaurants (id, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4)', [
            userId, body.location.lat, body.location.lng, body.prep_minutes,
          ])
        if (body.role === 'rider')
          await db.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [userId, body.capacity])
        return userId
      })
      reply.code(201)
      return { id, role: body.role, token: app.jwt.sign({ sub: id, role: body.role }) }
    },
  )

  app.post(
    '/api/auth/login',
    {
      config: strict,
      schema: {
        tags: ['auth'],
        security: [],
        summary: 'Exchange email and password for a JWT',
        body: z.object({ email: account.email, password: z.string().max(200) }),
        response: { 200: session, ...errors },
      },
    },
    async (req) => {
      const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email])
      const user = rows[0]
      const ok = await checkPassword(req.body.password, user?.password_hash ?? DUMMY_HASH)
      if (!user || !ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password')
      return { id: user.id, role: user.role, token: app.jwt.sign({ sub: user.id, role: user.role }) }
    },
  )
}
