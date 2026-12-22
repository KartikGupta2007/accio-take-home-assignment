import type { App } from './app.ts'
import { z } from 'zod'
import { requireRole } from './auth.ts'
import { config } from './config.ts'
import { pool } from './db.ts'
import { errors, forbidden, notFound } from './errors.ts'
import { latLng, type LatLng } from './geo.ts'
import { impatientRedis, redis } from './redis.ts'

const GEO = 'riders:geo' // positions of online riders
const SEEN = 'riders:seen' // last ping time of online riders
const LAST = 'riders:last' // last known position of every rider

export type RiderPosition = LatLng & { at: number }

/** Pings never touch Postgres: one Redis transaction, sent in one round trip, overwrites the old position. */
export async function savePings(pings: (LatLng & { id: string })[]) {
  if (pings.length === 0) return
  const at = Date.now()
  const pipe = redis.multi()
  for (const { id, lat, lng } of pings) {
    const position = JSON.stringify({ lat, lng, at })
    pipe.geoadd(GEO, lng, lat, id).zadd(SEEN, at, id).hset(LAST, id, position).publish(`rider:${id}`, position)
  }
  const results = await pipe.exec()
  const failed = results?.find(([err]) => err)
  if (failed) throw failed[0]
}

export async function lastPositions(riderIds: string[]) {
  const found = new Map<string, RiderPosition>()
  if (riderIds.length === 0) return found
  const raw = await redis.hmget(LAST, ...riderIds)
  riderIds.forEach((id, i) => raw[i] && found.set(id, JSON.parse(raw[i])))
  return found
}

export const lastPosition = async (riderId: string) => (await lastPositions([riderId])).get(riderId) ?? null

/** For answers about an order, which are right without the position too. A saved change must not end in an error. */
export const positionIfKnown = (riderId: string | null): Promise<RiderPosition | null> =>
  riderId ? impatientRedis.hget(LAST, riderId).then((raw) => raw && JSON.parse(raw)).catch(() => null) : Promise.resolve(null)

export const isOnline = (p: RiderPosition | null) => p !== null && Date.now() - p.at < config.RIDER_OFFLINE_MS

/** Online riders around a point, nearest first. */
export async function nearbyRiders(center: LatLng, radiusM: number, limit = 500) {
  const found = (await redis.geosearch(
    GEO, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][]
  if (found.length === 0) return []
  const offline = new Set(await offlineRiders(found.map(([id]) => id)))
  return found.filter(([id]) => !offline.has(id)).map(([id, dist]) => ({ id, distance_m: Number(dist) }))
}

export async function offlineRiders(riderIds: string[]) {
  if (riderIds.length === 0) return []
  const seen = await redis.zmscore(SEEN, ...riderIds)
  const oldest = Date.now() - config.RIDER_OFFLINE_MS
  return riderIds.filter((_, i) => Number(seen[i] ?? 0) <= oldest)
}

/** Lua keeps this atomic, so a ping that lands in between cannot be lost. */
export const removeSilentRiders = () =>
  redis.eval(
    `local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
     if #ids > 0 then redis.call('ZREM', KEYS[1], unpack(ids)); redis.call('ZREM', KEYS[2], unpack(ids)) end
     return #ids`,
    2, SEEN, GEO, Date.now() - config.RIDER_OFFLINE_MS,
  )

const params = z.object({ id: z.uuid() })

export function locationRoutes(app: App) {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Send a location ping (every 5 seconds)',
        params,
        body: latLng,
        response: { 200: z.object({ ok: z.literal(true) }), ...errors },
      },
    },
    async (req) => {
      if (req.user.sub !== req.params.id) throw forbidden('A rider can only send their own location')
      await savePings([{ id: req.params.id, ...req.body }])
      return { ok: true as const }
    },
  )

  app.get(
    '/api/riders/:id',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Rider state: online flag, last position and load',
        params,
        response: {
          200: z.object({
            id: z.string(),
            capacity: z.number(),
            active_orders: z.number(),
            online: z.boolean(),
            location: latLng.nullable(),
            last_seen_at: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { id } = req.params
      if (req.user.role === 'rider' && req.user.sub !== id) throw forbidden()
      const { rows } = await pool.query(
        `SELECT capacity, (SELECT count(*) FROM orders WHERE rider_id = r.id AND status IN ('READY', 'PICKED_UP')) AS active_orders
         FROM riders r WHERE id = $1`,
        [id],
      )
      if (!rows[0]) throw notFound('Rider')
      const position = await lastPosition(id)
      return {
        id,
        capacity: rows[0].capacity,
        active_orders: rows[0].active_orders,
        online: isOnline(position),
        location: position && { lat: position.lat, lng: position.lng },
        last_seen_at: position && new Date(position.at).toISOString(),
      }
    },
  )
}
