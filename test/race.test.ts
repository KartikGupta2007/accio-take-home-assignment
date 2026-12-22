import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const t = await startApp('race', 5)
const city = (lat: number) => ({ lat, lng: 77 })

test('race: 40 orders, 10 riders, parallel dispatch and accepts', async () => {
  const near = city(10)
  const capacity = 2
  const { riders, restaurants, customers } = await t.actors({ riders: 10, restaurants: 4, customers: 5, near, rider_capacity: capacity })
  const { dispatch } = await import('../src/dispatch.ts')
  const orders = await Promise.all(Array.from({ length: 40 }, (_, i) => t.readyOrder(customers[i % 5]!, restaurants[i % 4]!)))
  // Several workers handle the same orders at the same moment.
  await Promise.all([...orders, ...orders, ...orders].map((o) => dispatch(o.id)))

  const wins: string[] = []
  const finished = new Set<string>()
  let stop = false
  let worstLoad = 0
  const work = riders.map(async (rider) => {
    while (!stop) {
      await t.ping(rider, near)
      const offers = await t.offersOf(rider)
      const thief = riders[Math.floor(Math.random() * riders.length)]!
      const results = await Promise.all(
        offers.flatMap((o) => [t.accept(rider, o.offer_id), t.accept(rider, o.offer_id), t.accept(thief, o.offer_id)]),
      )
      for (const r of results) if (r.status === 200) wins.push(r.body.order_id)
      const mine = (await t.pool.query(`SELECT id FROM orders WHERE rider_id = $1 AND status = 'READY'`, [rider.id])).rows
      worstLoad = Math.max(worstLoad, mine.length)
      for (const order of mine) {
        assert.equal((await t.setStatus(order, rider, 'PICKED_UP')).status, 200)
        assert.equal((await t.setStatus(order, rider, 'DELIVERED')).status, 200)
        finished.add(order.id)
      }
      await sleep(20)
    }
  })
  const allDone = until(async () => finished.size === orders.length, 30_000).finally(() => (stop = true))
  await Promise.all([allDone, ...work])

  // Every offer was accepted twice by its rider and once by a thief, yet each order was won exactly once.
  assert.deepEqual(wins.sort(), orders.map((o) => o.id).sort())
  assert.ok(worstLoad <= capacity, `a rider held ${worstLoad}`)
  const { rows } = await t.pool.query(
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' AND order_id = ANY($1) GROUP BY order_id`, [orders.map((o) => o.id)],
  )
  assert.equal(rows.length, orders.length)
})

test('race: one rider with one free slot and many offers cannot exceed capacity', async () => {
  const near = city(12)
  const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near, rider_capacity: 1 })) as any
  await t.ping(rider, near)
  const orders = await Promise.all(Array.from({ length: 5 }, () => t.readyOrder(customer, restaurant)))
  await until(async () => (await t.offersOf(rider)).length)
  assert.equal((await t.offersOf(rider)).length, 1)

  // Forge the state that the reservation normally prevents: a live offer for every order.
  await t.pool.query(`UPDATE offers SET status = 'EXPIRED' WHERE rider_id = $1`, [rider.id])
  const { rows } = await t.pool.query(
    `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
     SELECT unnest($1::uuid[]), $2, 1, now() + interval '1 minute' ON CONFLICT DO NOTHING RETURNING id`,
    [orders.map((o) => o.id), rider.id],
  )
  assert.ok(rows.length >= 4)
  const results = await Promise.all(rows.map((r) => t.accept(rider, r.id)))
  assert.equal(results.filter((r) => r.status === 200).length, 1)
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.body.error.code === 'RIDER_FULL'))
})
