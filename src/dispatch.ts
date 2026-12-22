import { setTimeout as sleep } from 'node:timers/promises'
import { Queue, Worker } from 'bullmq'
import { z } from 'zod'
import type { App } from './app.ts'
import { requireRole } from './auth.ts'
import { config } from './config.ts'
import { type Db, pool, tx } from './db.ts'
import { AppError, errors, forbidden, notFound } from './errors.ts'
import { distanceM, latLng } from './geo.ts'
import { nearbyRiders, offlineRiders, positionIfKnown, removeSilentRiders } from './locations.ts'
import { findOrder, type Order } from './orders.ts'
import { announceOrder } from './redis.ts'

const BATCH_BONUS_M = 1_000
const BATCH_DROP_RADIUS_M = 1_500
const SURGE_MIN_WAITING = 5
const MAX_SURGE = 2

// A constant delay, because the default of BullMQ grows to 20 seconds.
const connection = { url: config.REDIS_URL, family: 0, retryStrategy: () => 500, connectTimeout: 2_000 }
const dispatchQueue = new Queue('dispatch', { connection: { ...connection, maxRetriesPerRequest: 3, socketTimeout: 5_000 } })
dispatchQueue.on('error', (err) => console.error('queue:', err.message))

// The job id is the order id, so an order is in the queue at most once.
const toJob = (orderId: string) => ({
  name: 'dispatch',
  data: { orderId },
  opts: { jobId: orderId, removeOnComplete: true, removeOnFail: true },
})

/** If Redis is down here the order is still READY in Postgres, and the sweep queues it again. */
export async function requestDispatch(orderId: string) {
  const { name, data, opts } = toJob(orderId)
  await dispatchQueue.add(name, data, opts).catch((err) => console.error('dispatch not queued', orderId, err))
}

/**
 * A rider has room again. Orders that found no rider sleep for 2 seconds, so without this the slot would go to
 * whichever order tries next, and new orders would overtake old ones. Several are queued, as this rider may not suit the first.
 */
export async function offerFreedSlot(riderId: string) {
  try {
    const at = await positionIfKnown(riderId)
    if (!at) return
    const { rows } = await pool.query(
      `SELECT o.id FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
         AND ${sqlDistance2('r.lat', 'r.lng', '$1::float8', '$2::float8')} < $3
       ORDER BY o.ready_at LIMIT 5`,
      [at.lat, at.lng, (config.DISPATCH_RADIUS_M * MAX_SURGE) ** 2],
    )
    if (rows.length) await dispatchQueue.addBulk(rows.map((r) => toJob(r.id)))
  } catch (err) {
    console.error('freed slot not offered', riderId, err) // the sweep finds these orders too, only later
  }
}

/** Locks the rider row, so all capacity decisions for one rider run one at a time. */
async function riderLoad(db: Db, riderId: string) {
  const { rows: riders } = await db.query('SELECT capacity FROM riders WHERE id = $1 FOR UPDATE', [riderId])
  // A separate statement: it must see what the previous lock holder committed.
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')) AS active,
            (SELECT count(*) FROM offers WHERE rider_id = $1 AND status = 'PENDING') AS pending`,
    [riderId],
  )
  return { capacity: riders[0].capacity as number, active: rows[0].active as number, pending: rows[0].pending as number }
}

type Candidate = { id: string; distance_m: number; tries: number; batched: boolean }

/** A live offer reserves a slot, so a rider never sees more offers than they can carry. */
const createOffer = (orderId: string, rider: Candidate, surge: number) =>
  tx(async (db) => {
    const { rowCount: waiting } = await db.query(
      `SELECT 1 FROM orders WHERE id = $1 AND status = 'READY' AND rider_id IS NULL FOR UPDATE`,
      [orderId],
    )
    if (!waiting) return 'done'
    const { rowCount: live } = await db.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId])
    if (live) return 'done'
    const load = await riderLoad(db, rider.id)
    if (load.active + load.pending >= load.capacity) return 'rider full'
    await db.query(
      `INSERT INTO offers (order_id, rider_id, distance_m, surge, batched, expires_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 millisecond')`,
      [orderId, rider.id, Math.round(rider.distance_m), surge, rider.batched, config.OFFER_TTL_MS],
    )
    return 'done'
  })

/** Squared distance in meters between two SQL points; accurate enough inside one city. */
const sqlDistance2 = (lat: string, lng: string, toLat: string, toLng: string) =>
  `(power((${lat} - ${toLat}) * 111320, 2) + power((${lng} - ${toLng}) * 111320 * cos(radians(${toLat})), 2))`

async function rankRiders(order: Order) {
  const radius = config.DISPATCH_RADIUS_M
  const nearby = await nearbyRiders(order.pickup, radius * MAX_SURGE)
  if (nearby.length === 0) return { surge: 1, riders: [] }

  // An order without its own drop has no route to share.
  const batchRadius = distanceM(order.pickup, order.drop) > 0 ? BATCH_DROP_RADIUS_M : 0
  const { rows } = await pool.query(
    `SELECT r.id,
       (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.order_id = $2) AS tries,
       EXISTS (SELECT 1 FROM orders b WHERE b.rider_id = r.id AND b.status = 'READY' AND b.restaurant_id = $3
               AND ${sqlDistance2('b.drop_lat', 'b.drop_lng', '$4::float8', '$5::float8')} < $6) AS batched
     FROM riders r
     WHERE r.id = ANY($1)
       AND r.capacity > (SELECT count(*) FROM orders a WHERE a.rider_id = r.id AND a.status IN ('READY', 'PICKED_UP'))
                      + (SELECT count(*) FROM offers p WHERE p.rider_id = r.id AND p.status = 'PENDING')
       AND NOT EXISTS (SELECT 1 FROM offers d WHERE d.rider_id = r.id AND d.order_id = $2
                       AND d.status = 'DECLINED' AND d.resolved_at > now() - interval '1 minute')`,
    [nearby.map((r) => r.id), order.id, order.restaurant_id, order.drop.lat, order.drop.lng, batchRadius ** 2],
  )
  const free = new Map(rows.map((r) => [r.id, r]))
  const candidates: Candidate[] = nearby.filter((r) => free.has(r.id)).map((r) => ({ ...r, ...free.get(r.id) }))

  const { rows: demand } = await pool.query(
    `SELECT count(*) AS waiting FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND ${sqlDistance2('r.lat', 'r.lng', '$1::float8', '$2::float8')} < $3`,
    [order.pickup.lat, order.pickup.lng, radius ** 2],
  )
  const waiting: number = demand[0].waiting
  const supply = candidates.filter((c) => c.distance_m <= radius).length
  const surge = waiting < SURGE_MIN_WAITING ? 1 : Math.min(MAX_SURGE, Math.max(1, waiting / Math.max(supply, 1)))

  const score = (c: Candidate) => c.distance_m - (c.batched ? BATCH_BONUS_M : 0)
  return {
    surge,
    // Riders who already let this order time out go to the back of the line.
    riders: candidates.filter((c) => c.distance_m <= radius * surge).sort((a, b) => a.tries - b.tries || score(a) - score(b)),
  }
}

export async function dispatch(orderId: string) {
  const order = await findOrder(orderId)
  if (!order || order.status !== 'READY' || order.rider_id) return
  const { surge, riders } = await rankRiders(order)
  for (const rider of riders) if ((await createOffer(orderId, rider, surge)) === 'done') return
  await pool.query(
    `UPDATE orders SET next_dispatch_at = now() + interval '2 seconds' WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId],
  )
}

/**
 * Offline riders who hold orders they have not collected, with the time this process first saw them offline.
 * Counting from here, not from their last ping, means that a Redis which lost all pings costs nobody an order.
 */
const missingSince = new Map<string, number>()

/** Takes uncollected orders back from riders who stay offline. Collected food stays with its rider. */
async function releaseLostRiders() {
  const { rows: holders } = await pool.query(`SELECT DISTINCT rider_id AS id FROM orders WHERE status = 'READY' AND rider_id IS NOT NULL`)
  const offline = new Set(await offlineRiders(holders.map((r) => r.id)))
  for (const id of missingSince.keys()) if (!offline.has(id)) missingSince.delete(id)
  for (const id of offline) if (!missingSince.has(id)) missingSince.set(id, Date.now())
  const lost = [...missingSince].filter(([, since]) => Date.now() - since >= config.RIDER_GRACE_MS).map(([id]) => id)
  if (lost.length === 0) return

  // One statement, so an order is never free while its old offer still counts as accepted.
  const { rows: freed } = await pool.query(
    `WITH freed AS (
       UPDATE orders SET rider_id = NULL, assigned_at = NULL, next_dispatch_at = now()
       WHERE id IN (SELECT id FROM orders WHERE rider_id = ANY($1) AND status = 'READY' FOR UPDATE SKIP LOCKED) RETURNING id)
     UPDATE offers SET status = 'ABANDONED', resolved_at = now()
     WHERE status = 'ACCEPTED' AND order_id IN (SELECT id FROM freed) RETURNING order_id`,
    [lost],
  )
  await Promise.all(freed.map((r) => announceOrder(r.order_id)))
}

/** Runs every second: expires offers, frees orders of lost riders and queues every READY order that has no live offer. */
export async function sweep() {
  await removeSilentRiders()
  await releaseLostRiders()
  // Rows that someone holds are skipped until the next second, so one stuck transaction cannot stop all others.
  await pool.query(
    `UPDATE offers SET status = 'EXPIRED', resolved_at = now()
     WHERE id IN (SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= now() FOR UPDATE SKIP LOCKED)`,
  )
  const { rows } = await pool.query(
    `SELECT id FROM orders o
     WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= now()
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY next_dispatch_at LIMIT 500`,
  )
  if (rows.length) await dispatchQueue.addBulk(rows.map((r) => toJob(r.id)))
}

export async function startDispatcher() {
  const worker = new Worker('dispatch', (job) => dispatch(job.data.orderId), {
    connection: { ...connection, maxRetriesPerRequest: null },
    concurrency: 10,
    // If a worker dies, its orders are picked up again after seconds, not after the default minute.
    lockDuration: 2_000,
    stalledInterval: 2_000,
  })
  worker.on('failed', (job, err) => console.error('dispatch job failed', job?.id, err))
  worker.on('error', (err) => console.error('dispatch worker:', err.message))

  // A plain loop, not a scheduled job: a schedule kept in Redis would be gone after a Redis restart.
  // Every instance runs it, which is safe because a sweep only expires and queues what is due.
  let stopped = false
  const sweeping = (async () => {
    while (!stopped) {
      await sweep().catch((err) => console.error('sweep failed', err))
      await sleep(1_000)
    }
  })()
  return async () => {
    stopped = true
    await Promise.all([worker.close(), sweeping])
  }
}

export const closeQueues = () => dispatchQueue.close()

const expired = () => new AppError(409, 'OFFER_EXPIRED', 'This offer expired and moved to the next rider')

/** Lock order is always order, offer, rider. Every caller follows it, so they cannot deadlock. */
async function resolveOffer(riderId: string, offerId: string, answer: 'ACCEPTED' | 'DECLINED') {
  const orderId = await tx(async (db) => {
    const { rows: found } = await db.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId])
    if (!found[0]) throw notFound('Offer')
    const id: string = found[0].order_id
    const { rows: orders } = await db.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [id])
    // clock_timestamp, not now(): time spent waiting for the lock counts against the 30 seconds.
    const { rows: offers } = await db.query(
      'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    )
    const [order, offer] = [orders[0], offers[0]]

    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.late))
      throw expired()
    if (offer.status !== 'PENDING')
      throw new AppError(409, 'OFFER_CLOSED', `This offer is already ${offer.status}`, { status: offer.status })

    if (answer === 'ACCEPTED') {
      if (order.status !== 'READY' || order.rider_id)
        throw new AppError(409, 'ORDER_UNAVAILABLE', 'This order no longer needs a rider')
      const load = await riderLoad(db, riderId)
      if (load.active >= load.capacity) throw new AppError(409, 'RIDER_FULL', 'You are at full capacity')
      await db.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [id, riderId])
    }
    // Checked once more, because the wait for the rider's lock can outlast the offer.
    const { rowCount: inTime } = await db.query(
      'UPDATE offers SET status = $2, resolved_at = now() WHERE id = $1 AND expires_at > clock_timestamp()',
      [offerId, answer],
    )
    if (!inTime) throw expired()
    return id
  })
  if (answer === 'ACCEPTED') await announceOrder(orderId)
  else await Promise.all([requestDispatch(orderId), offerFreedSlot(riderId)])
  return { offer_id: offerId, order_id: orderId, status: answer }
}

const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() })
const tags = ['riders']

export function dispatchRoutes(app: App) {
  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags,
        summary: 'Live offers for this rider',
        params: z.object({ id: z.uuid() }),
        response: {
          200: z.object({
            offers: z.array(
              z.object({
                offer_id: z.string(),
                order_id: z.string(),
                expires_at: z.string(),
                distance_m: z.number(),
                surge: z.number().describe('Above 1 when 5 or more orders wait nearby and outnumber the free riders'),
                batched: z.boolean().describe('True when it shares a route with an order you already have'),
                pickup: latLng,
                drop: latLng,
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      if (req.user.role === 'rider' && req.user.sub !== req.params.id) throw forbidden()
      const { rows } = await pool.query(
        `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.surge, f.batched,
                json_build_object('lat', r.lat, 'lng', r.lng) AS pickup,
                json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS drop
         FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.id = o.restaurant_id
         WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now() ORDER BY f.created_at`,
        [req.params.id],
      )
      return { offers: rows.map((r) => ({ ...r, expires_at: r.expires_at.toISOString() })) }
    },
  )

  for (const [action, answer] of [['accept', 'ACCEPTED'], ['decline', 'DECLINED']] as const)
    app.post(
      `/api/riders/:id/offers/:offerId/${action}`,
      {
        onRequest: requireRole('rider'),
        schema: {
          tags,
          summary: action === 'accept' ? 'Accept an offer within 30 seconds' : 'Decline an offer; it moves on at once',
          description:
            'Returns 409 OFFER_EXPIRED after the timeout. An offer can be answered once: a repeat gets 409 OFFER_CLOSED, and ' +
            '`details.status` tells a client that lost the first response what its answer was.',
          params: offerParams,
          response: {
            200: z.object({ offer_id: z.string(), order_id: z.string(), status: z.enum(['ACCEPTED', 'DECLINED']) }),
            ...errors,
          },
        },
      },
      async (req) => {
        if (req.user.sub !== req.params.id) throw forbidden()
        return resolveOffer(req.params.id, req.params.offerId, answer)
      },
    )
}
