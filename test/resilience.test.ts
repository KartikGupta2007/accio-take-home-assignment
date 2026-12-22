import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const t = await startApp('resilience', 7, { OFFER_TTL_MS: '1500' })
const { redis } = await import('../src/redis.ts')
const { tx } = await import('../src/db.ts')
const near = { lat: 12.9716, lng: 77.5946 }

test('a Postgres connection lost inside a transaction does not end the process', async () => {
  const doomed = tx(async (db) => {
    const { rows } = await db.query('SELECT pg_backend_pid() AS pid')
    await t.pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid])
    await sleep(100)
    await db.query('SELECT 1')
  })
  await assert.rejects(doomed)
  assert.equal((await t.api('GET', '/healthz')).status, 200)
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
