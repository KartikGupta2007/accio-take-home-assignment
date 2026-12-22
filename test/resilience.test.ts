import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const t = await startApp('resilience', 7, { OFFER_TTL_MS: '1500' })
const { redis } = await import('../src/redis.ts')
const { tx } = await import('../src/db.ts')
const near = { lat: 12.9716, lng: 77.5946 }

test('a transaction that loses its Postgres connection runs again', async () => {
  let runs = 0
  const result = await tx(async (db) => {
    const { rows } = await db.query('SELECT pg_backend_pid() AS pid')
    if (++runs === 1) await t.pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid])
    await sleep(100)
    return (await db.query('SELECT 42 AS answer')).rows[0].answer
  })
  assert.deepEqual([result, runs], [42, 2])
})

test('requests wait while Postgres drops every connection', async () => {
  const { restaurants: [restaurant], customers } = (await t.actors({ customers: 10, near })) as any
  let cutting = true
  const cuts = (async () => {
    for (let i = 0; i < 10; i++) {
      await t.pool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')
      await sleep(50)
    }
    cutting = false
  })()
  const statuses = new Set<number>()
  const client = async (customer: any) => {
    while (cutting) {
      const body = { restaurant_id: restaurant.id, items: [{ name: 'Dosa' }] }
      const order = await t.api('POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() })
      const read = await t.api('GET', `/api/orders/${order.body.id}`, customer.token)
      for (const { status } of [order, read]) statuses.add(status)
    }
  }
  await Promise.all([cuts, ...customers.map(client)])
  assert.ok([...statuses].every((s) => s < 300), `statuses were ${[...statuses]}`)
})

test('dispatch recovers after Redis loses everything', async () => {
  const { riders: [first, second], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  await redis.flushdb()
  await t.ping(first, near)
  const order = await t.readyOrder(customer, restaurant)
  const missed = await until(async () => (await t.offersOf(first))[0])
  await redis.flushdb()
  // The first offer still expires, and the order still reaches a rider who pings again.
  const offer = await until(async () => {
    await t.ping(second, near)
    return (await t.offersOf(second))[0]
  })
  assert.equal(offer.order_id, order.id)
  assert.equal((await t.accept(first, missed.offer_id)).status, 409)
  assert.equal((await t.accept(second, offer.offer_id)).status, 200)
})
