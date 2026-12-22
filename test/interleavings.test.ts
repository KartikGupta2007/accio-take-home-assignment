import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { startApp, until } from './helpers.ts'

// Rare orders of events, each forced to happen: a lock held at the wrong moment, a slow answer, a client that stalls.
const t = await startApp('interleavings', 8)
const { redis } = await import('../src/redis.ts')
const { tx } = await import('../src/db.ts')
const { savePings } = await import('../src/locations.ts')

/** One rider per place, so the offer always goes to that rider. */
async function offered(lat: number) {
  const near = { lat, lng: 77 }
  const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near })) as any
  const order = await t.readyOrder(customer, restaurant)
  const offer = await until(async () => (await t.offersOf(rider))[0])
  return { near, rider, restaurant, customer, order, offerId: offer.offer_id as string }
}

test('a tracking client that stopped reading cannot end the server process', async () => {
  // A second app instance, because the bug ends the process that serves the stream.
  const server = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, PORT: '0', LOG_LEVEL: 'info' } })
  after(() => server.kill())
  let stdout = ''
  server.stdout.on('data', (d) => (stdout += d))
  let stderr = ''
  server.stderr.on('data', (d) => (stderr += d))
  const port = Number(await until(async () => /127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]))
  const healthy = () => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)

  const { near, rider, customer, order, offerId } = await offered(10)
  await t.accept(rider, offerId)
  const client = connect(port, '127.0.0.1')
  after(() => client.destroy())
  client.on('error', () => {})
  client.write(`GET /api/orders/${order.id}/track HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${customer.token}\r\n\r\n`)
  await new Promise((resolve) => client.once('data', resolve))
  client.pause()
  for (let i = 0; i < 40; i++) {
    await savePings(Array.from({ length: 250 }, () => ({ id: rider.id, ...near })))
    await sleep(5)
  }
  await t.setStatus(order, rider, 'PICKED_UP')
  await t.setStatus(order, rider, 'DELIVERED')
  // The rider is still on shift and pings on. Without pings, the 10 second ETA timer does the same.
  for (let i = 0; i < 4; i++) {
    await sleep(100)
    await t.ping(rider, near)
  }
  await sleep(200)
  assert.ok(await healthy(), `the server is gone: ${stderr.match(/^Error.*$/m)?.[0]}`)
})

test('a ping right after the accept never shows a location event without a rider', async () => {
  const { rider, customer, order, offerId } = await offered(20)
  const stream = t.openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  const { events } = stream
  await until(async () => events.length)
  // Widen the window: the position lookup in refresh() takes 200 ms, as with a slow Redis.
  const hmget = redis.hmget
  redis.hmget = (async (...args: [string, string]) => {
    const found = await hmget.apply(redis, args)
    await sleep(200)
    return found
  }) as unknown as typeof redis.hmget
  try {
    assert.equal((await t.accept(rider, offerId)).status, 200)
    await sleep(100)
    await t.ping(rider, { lat: 20.001, lng: 77 })
    const assigned = await until(async () => events.find((e) => e.rider))
    assert.deepEqual(events.filter((e) => e.type === 'location' && !e.rider), [])
    assert.equal(assigned.rider.location.lat, 20.001)
  } finally {
    redis.hmget = hmget
  }
  for (const status of ['PICKED_UP', 'DELIVERED']) await t.setStatus(order, rider, status)
  await stream.finished
})

test('one locked offer does not stop the expiry of all other offers', async () => {
  const [stuck, other] = [await offered(30), await offered(31)]
  await t.pool.query(`UPDATE offers SET expires_at = clock_timestamp() + interval '700 milliseconds' WHERE id = ANY($1)`, [
    [stuck.offerId, other.offerId],
  ])
  const status = await tx(async (db) => {
    // What an accept holds when its instance freezes in the middle of the transaction.
    await db.query('SELECT 1 FROM offers WHERE id = $1 FOR UPDATE', [stuck.offerId])
    await sleep(4_000)
    return (await t.pool.query('SELECT status FROM offers WHERE id = $1', [other.offerId])).rows[0].status
  })
  assert.equal(status, 'EXPIRED')
})

test('an accept that waits for the rider lock until after the expiry is refused', async () => {
  const { rider, offerId } = await offered(40)
  const { accepting } = await tx(async (db) => {
    await db.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [rider.id])
    await t.pool.query(`UPDATE offers SET expires_at = clock_timestamp() + interval '300 milliseconds' WHERE id = $1`, [offerId])
    const accepting = t.accept(rider, offerId)
    await sleep(800)
    return { accepting }
  })
  const { status, body } = await accepting
  assert.deepEqual([status, body.error?.code], [409, 'OFFER_EXPIRED'])
})

test('a request that finds all database connections busy gets 503, not 500', async () => {
  const { customers: [customer], restaurants: [restaurant] } = (await t.actors({ near: { lat: 50, lng: 77 } })) as any
  const order = await t.place(customer, restaurant)
  const busy = Array.from({ length: 20 }, () => tx((db) => db.query('SELECT pg_sleep(5.5)')))
  await sleep(100)
  const res = await t.api('GET', `/api/orders/${order.id}`, customer.token)
  await Promise.all(busy)
  assert.ok([200, 503].includes(res.status), `got ${res.status} ${res.body.error?.code}`)
})

test('the first and only create still answers 201 when its insert runs again', async () => {
  const { customers: [customer], restaurants: [restaurant] } = (await t.actors({ near: { lat: 60, lng: 77 } })) as any
  // The insert commits, then the connection is lost before the answer arrives.
  const query = pg.Client.prototype.query as any
  let lost = 0
  pg.Client.prototype.query = function (this: any, text: any, values: any, done: any) {
    if (lost || typeof text !== 'string' || !text.startsWith('INSERT INTO orders')) return query.call(this, text, values, done)
    lost++
    return query.call(this, text, values, () => done(new Error('Connection terminated unexpectedly')))
  } as any
  try {
    const body = { restaurant_id: restaurant.id, items: [{ name: 'Dosa' }] }
    const res = await t.api('POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() })
    assert.deepEqual([lost, res.status], [1, 201])
  } finally {
    pg.Client.prototype.query = query
  }
})
