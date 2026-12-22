import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { App } from './app.ts'
import type { Role } from './auth.ts'
import { tx } from './db.ts'
import { errors } from './errors.ts'
import { latLng, offset } from './geo.ts'
import { savePings } from './locations.ts'

const count = z.number().int().min(0).max(1_000).default(0)
const actor = z.object({ id: z.string(), token: z.string() })

/** Registered only when EVAL_HOOKS is on. */
export function evalRoutes(app: App) {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        security: [],
        summary: 'Create test actors with tokens',
        description:
          'Restaurants sit exactly at `near`. Riders start online 1 to 2 km away and go offline after 60 seconds without a ping.',
        body: z.object({
          riders: count,
          restaurants: count,
          customers: count,
          near: latLng.default({ lat: 12.9716, lng: 77.5946 }),
          rider_capacity: z.number().int().min(1).max(20).default(2),
        }),
        response: {
          200: z.object({
            riders: z.array(actor.extend({ capacity: z.number() })),
            restaurants: z.array(actor),
            customers: z.array(actor),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { near, rider_capacity: capacity } = req.body
      const make = (role: Role, n: number) =>
        Array.from({ length: n }, () => {
          const id = randomUUID()
          return { id, token: app.jwt.sign({ sub: id, role }) }
        })
      const riders = make('rider', req.body.riders)
      const restaurants = make('restaurant', req.body.restaurants)
      const customers = make('customer', req.body.customers)
      const ids = (list: { id: string }[]) => list.map((a) => a.id)

      await tx(async (db) => {
        for (const [role, list] of [['rider', riders], ['restaurant', restaurants], ['customer', customers]] as const)
          await db.query(`INSERT INTO users (id, role, name) SELECT unnest($1::uuid[]), $2, 'Eval ' || $2`, [ids(list), role])
        await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [ids(riders), capacity])
        await db.query('INSERT INTO restaurants (id, lat, lng) SELECT unnest($1::uuid[]), $2, $3', [
          ids(restaurants), near.lat, near.lng,
        ])
      })
      await savePings(
        riders.map(({ id }) => ({ id, ...offset(near, 1_000 + Math.random() * 1_000, Math.random() * 2 * Math.PI) })),
      )
      return { riders: riders.map((r) => ({ ...r, capacity })), restaurants, customers }
    },
  )
}
