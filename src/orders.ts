import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { orderAliases } from './aliases.ts'
import type { App } from './app.ts'
import { anyRole, requireRole, type Role, type User } from './auth.ts'
import { type Db, pool, tx } from './db.ts'
import { offerFreedSlot, requestDispatch } from './dispatch.ts'
import { AppError, errors, forbidden, notFound } from './errors.ts'
import { etaSeconds, latLng, type LatLng, type Trip } from './geo.ts'
import { isOnline, positionIfKnown, type RiderPosition } from './locations.ts'
import { announceOrder } from './redis.ts'

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const
export type Status = (typeof STATUSES)[number]

/** Every legal move and who may make it. Admins may make any legal move. */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant'] },
  // Admins only: the way out when a rider disappears with the food.
  PICKED_UP: { DELIVERED: ['rider'], CANCELLED: [] },
  DELIVERED: {},
  CANCELLED: {},
}

export type Order = {
  id: string
  customer_id: string
  restaurant_id: string
  rider_id: string | null
  status: Status
  payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE'
  items: { name: string; qty: number; price: number }[]
  total: number
  pickup: LatLng
  drop: LatLng
  prep_minutes: number
  request_hash: string
  promised_at: Date
  placed_at: Date
  paid_at: Date | null
  accepted_at: Date | null
  ready_at: Date | null
  assigned_at: Date | null
  picked_up_at: Date | null
  delivered_at: Date | null
  cancelled_at: Date | null
  other_orders: Trip[] | null
}

export const SELECT_ORDER = `
  SELECT o.*, r.prep_minutes,
         json_build_object('lat', r.lat, 'lng', r.lng) AS pickup,
         json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS drop,
         (SELECT json_agg(json_build_object(
                   'status', b.status,
                   'pickup', json_build_object('lat', p.lat, 'lng', p.lng),
                   'drop', json_build_object('lat', b.drop_lat, 'lng', b.drop_lng)))
          FROM orders b JOIN restaurants p ON p.id = b.restaurant_id
          WHERE b.rider_id = o.rider_id AND b.id <> o.id AND b.status IN ('READY', 'PICKED_UP')) AS other_orders
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`

export async function findOrder(id: string, db: Db = pool, lock = ''): Promise<Order | undefined> {
  const { rows } = await db.query(`${SELECT_ORDER} WHERE o.id = $1 ${lock}`, [id])
  return rows[0]
}

const OWNER_COLUMN = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' } as const

export async function orderFor(user: User, id: string, db: Db = pool, lock = ''): Promise<Order> {
  const order = await findOrder(id, db, lock)
  if (!order) throw notFound('Order')
  if (user.role !== 'admin' && order[OWNER_COLUMN[user.role]] !== user.sub) throw forbidden()
  return order
}

export async function ordersOf(user: User, limit: number, status?: Status): Promise<Order[]> {
  const owner = user.role === 'admin' ? 'TRUE OR $1::uuid IS NULL' : `o.${OWNER_COLUMN[user.role]} = $1`
  const { rows } = await pool.query(
    `${SELECT_ORDER} WHERE (${owner}) AND ($2::text IS NULL OR o.status = $2) ORDER BY o.placed_at DESC LIMIT $3`,
    [user.sub, status ?? null, limit],
  )
  return rows
}

const iso = (d: Date | null) => d && d.toISOString()

/** The rider's position is shared only while they carry or collect the order. */
export function presentOrder(o: Order, position: RiderPosition | null) {
  const live = o.status === 'READY' || o.status === 'PICKED_UP' ? position : null
  const eta = etaSeconds({ ...o, rider: live })
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: o.pickup,
    drop: o.drop,
    rider: o.rider_id
      ? {
          id: o.rider_id,
          location: live && { lat: live.lat, lng: live.lng },
          online: live && isOnline(live),
          last_seen_at: live && new Date(live.at).toISOString(),
        }
      : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : (iso(o.delivered_at) ?? new Date(Date.now() + eta * 1000).toISOString()),
    promised_at: o.promised_at.toISOString(),
    placed_at: o.placed_at.toISOString(),
    paid_at: iso(o.paid_at),
    accepted_at: iso(o.accepted_at),
    ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at),
    picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at),
    cancelled_at: iso(o.cancelled_at),
  }
}

export const presentLive = async (o: Order) => presentOrder(o, await positionIfKnown(o.rider_id))

const time = z.string().nullable()
export const orderSchema = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number(),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), qty: z.number(), price: z.number() })),
  pickup: latLng,
  drop: latLng,
  rider: z
    .object({ id: z.string(), location: latLng.nullable(), online: z.boolean().nullable(), last_seen_at: time })
    .nullable(),
  eta_seconds: z.number().nullable(),
  eta_at: time,
  promised_at: z.string(),
  placed_at: z.string(),
  paid_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
})

const newOrder = z.object({
  restaurant_id: z.uuid(),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200).default('Item'),
        qty: z.number().int().min(1).max(100).default(1),
        price: z.number().min(0.01).max(100_000).default(100).describe('Price of one unit'),
      }),
    )
    .min(1)
    .max(50),
  drop: latLng.optional().describe('Where to deliver. Defaults to the location of the restaurant.'),
})

async function createOrder(customerId: string, key: string, body: z.infer<typeof newOrder>) {
  const { rows: places } = await pool.query('SELECT lat, lng, prep_minutes FROM restaurants WHERE id = $1', [
    body.restaurant_id,
  ])
  const place = places[0]
  if (!place) throw notFound('Restaurant')
  const pickup = { lat: place.lat, lng: place.lng }
  const drop = body.drop ?? pickup
  const total = body.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0) / 100
  const eta = etaSeconds({ status: 'PLACED', pickup, drop, prep_minutes: place.prep_minutes, accepted_at: null, rider: null })
  const promisedAt = new Date(Date.now() + (eta ?? 0) * 1.2 * 1000)
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex')

  // The unique index decides the winner when the same request arrives twice at once. The winner is the one whose id was saved.
  const id = randomUUID()
  await pool.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, items, total, drop_lat, drop_lng, idempotency_key, request_hash, promised_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (customer_id, idempotency_key) DO NOTHING`,
    [id, customerId, body.restaurant_id, JSON.stringify(body.items), total, drop.lat, drop.lng, key, hash, promisedAt],
  )
  const { rows } = await pool.query<Order>(`${SELECT_ORDER} WHERE o.customer_id = $1 AND o.idempotency_key = $2`, [
    customerId, key,
  ])
  const order = rows[0]!
  if (order.request_hash !== hash)
    throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body')
  return { order, created: order.id === id }
}

export async function changeStatus(user: User, id: string, to: Status): Promise<Order> {
  const updated = await tx(async (db) => {
    const order = await orderFor(user, id, db, 'FOR UPDATE OF o')
    const allowed = TRANSITIONS[order.status][to]
    // A legal move by a role that may never make it is 403. An illegal move, or one that comes too late, is 409.
    const mayEver = Object.values(TRANSITIONS).some((moves) => moves[to]?.includes(user.role))
    if (allowed && !mayEver && user.role !== 'admin') throw forbidden(`A ${user.role} cannot set ${to}`)
    if (!allowed || (user.role !== 'admin' && !allowed.includes(user.role)))
      throw new AppError(409, 'ILLEGAL_TRANSITION', `A ${user.role} cannot move an order from ${order.status} to ${to}`, {
        from: order.status,
        to,
      })
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID')
      throw new AppError(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted before payment succeeds')
    if (to === 'PICKED_UP' && !order.rider_id)
      throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has accepted this order yet')

    await db.query(
      `UPDATE orders SET status = $2, ${to.toLowerCase()}_at = now(),
         next_dispatch_at = CASE WHEN $2 = 'READY' THEN now() END,
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_DUE' ELSE payment_status END
       WHERE id = $1`,
      [id, to],
    )
    if (to === 'CANCELLED')
      await db.query(
        `UPDATE offers SET status = 'CANCELLED', resolved_at = now() WHERE order_id = $1 AND status = 'PENDING'`,
        [id],
      )
    return (await findOrder(id, db))!
  })

  await announceOrder(id)
  if (to === 'READY') await requestDispatch(id)
  if ((to === 'DELIVERED' || to === 'CANCELLED') && updated.rider_id) await offerFreedSlot(updated.rider_id)
  return updated
}

const params = z.object({ id: z.uuid() })
const tags = ['orders']

export function orderRoutes(app: App) {
  app.post(
    '/api/orders',
    {
      onRequest: requireRole('customer'),
      preValidation: orderAliases,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      schema: {
        tags,
        summary: 'Create an order (idempotent)',
        description:
          'Returns 201 for a new order. The same key with the same body returns the first order with 200. The same key with a different body returns 409.',
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(200) }),
        body: newOrder,
        response: { 200: orderSchema, 201: orderSchema, ...errors },
      },
    },
    async (req, reply) => {
      const { order, created } = await createOrder(req.user.sub, req.headers['idempotency-key'], req.body)
      reply.code(created ? 201 : 200)
      return presentLive(order)
    },
  )

  app.get(
    '/api/orders',
    {
      onRequest: anyRole,
      schema: {
        tags,
        summary: 'List your own orders, newest first',
        querystring: z.object({
          status: z.enum(STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: { 200: z.object({ orders: z.array(orderSchema) }), ...errors },
      },
    },
    async (req) => ({
      orders: await Promise.all((await ordersOf(req.user, req.query.limit, req.query.status)).map(presentLive)),
    }),
  )

  app.get(
    '/api/orders/:id',
    {
      onRequest: anyRole,
      schema: { tags, summary: 'Get one order with live ETA', params, response: { 200: orderSchema, ...errors } },
    },
    async (req) => presentLive(await orderFor(req.user, req.params.id)),
  )

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: anyRole,
      schema: {
        tags,
        summary: 'Move an order to its next status',
        description:
          'Restaurant: ACCEPTED (after payment), READY. Assigned rider: PICKED_UP, DELIVERED. ' +
          'CANCELLED: customer until the food is READY, restaurant until pickup, admin until delivery. Anything else returns 409.',
        params,
        body: z.object({ status: z.enum(STATUSES) }),
        response: { 200: orderSchema, ...errors },
      },
    },
    async (req) => presentLive(await changeStatus(req.user, req.params.id, req.body.status)),
  )
}
