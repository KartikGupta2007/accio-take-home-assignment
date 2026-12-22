import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { startApp } from './helpers.ts'

const t = await startApp('orders', 1)
const { restaurants: [restaurant, otherRestaurant], customers: [customer, stranger] } = (await t.actors({
  restaurants: 2,
  customers: 2,
})) as any

test('accounts: register, login, and one error format', async () => {
  const account = { name: 'Asha', email: 'Asha@Example.com', password: 'long-enough' }
  const created = await t.api('POST', '/api/auth/register', undefined, { role: 'customer', ...account })
  assert.equal(created.status, 201)
  assert.equal((await t.api('POST', '/api/auth/register', undefined, { role: 'customer', ...account })).status, 409)
  assert.equal((await t.api('POST', '/api/auth/register', undefined, { role: 'admin', ...account })).status, 400)

  const login = await t.api('POST', '/api/auth/login', undefined, account)
  assert.equal(login.status, 200)
  assert.equal((await t.api('GET', '/api/orders', login.body.token)).status, 200)

  const failures = [
    await t.api('POST', '/api/auth/login', undefined, { ...account, password: 'wrong-password' }),
    await t.api('GET', '/api/orders'),
    await t.api('GET', '/api/orders', 'garbage'),
    await t.api('GET', '/api/orders/not-a-uuid', login.body.token),
    await t.api('GET', `/api/orders/${randomUUID()}`, login.body.token),
    await t.api('GET', '/api/ops/delays', login.body.token),
    await t.api('GET', '/api/nope'),
    await t.api('POST', '/api/auth/login', undefined, '{broken'),
    await t.api('GET', '/api/orders/%zz'),
    await t.api('GET', `/api/orders/${'x'.repeat(300)}`),
  ]
  const longHeader = await t.api('GET', '/api/orders', customer.token, undefined, { 'x-long': 'k'.repeat(20_000) })
  assert.equal(longHeader.status, 431)
  failures.push(longHeader)
  assert.deepEqual(failures.slice(0, 9).map((f) => f.status), [401, 401, 401, 400, 404, 403, 404, 400, 400])
  for (const f of failures) {
    assert.equal(typeof f.body.error.code, 'string')
    assert.equal(typeof f.body.error.message, 'string')
  }
})

test('order input is validated', async () => {
  const good = { restaurant_id: restaurant.id, items: [{ name: 'Soup', qty: 1, price: 10 }], drop: { lat: 12.97, lng: 77.59 } }
  const send = (body: object, headers: Record<string, string> = { 'idempotency-key': randomUUID() }, token = customer.token) =>
    t.api('POST', '/api/orders', token, body, headers)
  assert.equal((await send(good)).status, 201)
  assert.equal((await send(good, {})).status, 400)
  assert.equal((await send({ ...good, items: [] })).status, 400)
  assert.equal((await send({ ...good, items: [{ name: 'Soup', qty: -1, price: 10 }] })).status, 400)
  assert.equal((await send({ ...good, items: [{ name: 'Soup', qty: 1, price: -5 }] })).status, 400)
  assert.equal((await send({ ...good, drop: { lat: 200, lng: 0 } })).status, 400)
  assert.equal((await send({ ...good, restaurant_id: randomUUID() })).status, 404)
  assert.equal((await send(good, undefined, restaurant.token)).status, 403)
  assert.equal((await send({ ...good, items: [{ name: 'So\u0000up', qty: 1, price: 10 }] })).status, 400)
})

test('totals are exact and common field spellings work', async () => {
  const body = { restaurantId: restaurant.id, items: [{ name: 'A', quantity: 3, price: 0.1 }, { name: 'B', quantity: 1, price: 19.99 }] }
  const res = await t.api('POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() })
  assert.equal(res.status, 201)
  assert.equal(res.body.total, 20.29)

  const loose = { restaurant_id: restaurant.id, items: [{ price: 10.125 }], destination: 'Flat 4, MG Road' }
  assert.equal((await t.api('POST', '/api/orders', customer.token, loose, { 'idempotency-key': randomUUID() })).body.total, 10.13)
  const home = { lat: 12.95, lng: 77.6 }
  const elsewhere = { ...loose, customer_location: home }
  assert.deepEqual((await t.api('POST', '/api/orders', customer.token, elsewhere, { 'idempotency-key': randomUUID() })).body.drop, home)
  assert.deepEqual((await t.api('POST', '/api/orders', customer.token, { ...loose, ...home }, { 'idempotency-key': randomUUID() })).body.drop, home)
  assert.deepEqual((await t.api('POST', '/api/orders', customer.token, { ...loose, lat: 1, lng: 1, dropoff: home }, { 'idempotency-key': randomUUID() })).body.drop, home)
})

test('20 parallel requests with one key create one order', async () => {
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Soup', qty: 1, price: 10 }] }
  const headers = { 'idempotency-key': 'same-key' }
  const all = await Promise.all(Array.from({ length: 20 }, () => t.api('POST', '/api/orders', customer.token, body, headers)))
  assert.equal(new Set(all.map((r) => r.body.id)).size, 1)
  assert.equal(all.filter((r) => r.status === 201).length, 1)
  assert.equal(all.filter((r) => r.status === 200).length, 19)

  const changed = { ...body, items: [{ name: 'Cake', qty: 1, price: 10 }] }
  assert.equal((await t.api('POST', '/api/orders', customer.token, changed, headers)).status, 409)
  // Keys belong to one customer.
  assert.equal((await t.api('POST', '/api/orders', stranger.token, changed, headers)).status, 201)
})

test('only legal transitions by the right people', async () => {
  const order = await t.place(customer, restaurant)
  assert.equal(order.status, 'PLACED')
  assert.equal((await t.setStatus(order, restaurant, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED')
  assert.equal((await t.pay(order)).status, 200)

  for (const status of ['PLACED', 'READY', 'PICKED_UP', 'DELIVERED'])
    assert.equal((await t.setStatus(order, restaurant, status)).body.error.code, 'ILLEGAL_TRANSITION', status)
  assert.equal((await t.setStatus(order, customer, 'ACCEPTED')).status, 403)
  assert.equal((await t.setStatus(order, otherRestaurant, 'ACCEPTED')).status, 403)
  assert.equal((await t.setStatus(order, stranger, 'CANCELLED')).status, 403)
  assert.equal((await t.api('GET', `/api/orders/${order.id}`, stranger.token)).status, 403)
  assert.equal((await t.setStatus(order, restaurant, 'NONSENSE')).status, 400)

  assert.equal((await t.setStatus(order, restaurant, 'ACCEPTED')).body.status, 'ACCEPTED')
  assert.equal((await t.setStatus(order, restaurant, 'ACCEPTED')).status, 409)
  assert.equal((await t.setStatus(order, restaurant, 'READY')).body.status, 'READY')
  assert.equal((await t.setStatus(order, customer, 'CANCELLED')).status, 409)

  const admin = (await t.api('POST', '/api/auth/login', undefined, { email: 'admin@test.dev', password: 'admin-password' })).body
  assert.equal((await t.setStatus(order, admin, 'PICKED_UP')).body.error.code, 'NO_RIDER_ASSIGNED')
  assert.equal((await t.setStatus(order, admin, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION')
})

test('cancelling a paid order marks a refund and ends the order', async () => {
  const order = await t.place(customer, restaurant)
  await t.pay(order)
  const cancelled = await t.setStatus(order, customer, 'CANCELLED')
  assert.equal(cancelled.body.status, 'CANCELLED')
  assert.equal(cancelled.body.payment_status, 'REFUND_DUE')
  assert.equal(cancelled.body.eta_seconds, null)
  assert.equal((await t.setStatus(order, restaurant, 'ACCEPTED')).status, 409)
})

test('webhook rejects forged, stale and wrong events, and counts repeats once', async () => {
  const order = await t.place(customer, restaurant)
  const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }
  const now = Math.floor(Date.now() / 1000)
  const paid = async () => (await t.api('GET', `/api/orders/${order.id}`, customer.token)).body.payment_status

  assert.equal((await t.webhook(event, 'wrong-secret')).status, 401)
  assert.equal((await t.webhook(event, undefined, now - 310)).status, 401)
  assert.equal((await t.webhook(event, undefined, now + 310)).status, 401)
  assert.equal((await t.api('POST', '/api/payments/webhook', undefined, event)).status, 401)
  assert.equal((await t.api('POST', '/api/payments/webhook', undefined, event, { 'x-signature': `t=${now},v1=abc` })).status, 401)
  assert.equal((await t.webhook({ ...event, data: { ...event.data, amount: 1 } })).status, 422)
  assert.equal((await t.webhook({ ...event, data: { ...event.data, order_id: randomUUID() } })).status, 404)
  assert.equal((await t.webhook({ id: 'x' })).status, 400)
  assert.equal(await paid(), 'PENDING')

  // The earlier rejected attempts did not burn the event id.
  const all = await Promise.all(Array.from({ length: 10 }, () => t.webhook(event)))
  assert.ok(all.every((r) => r.status === 200))
  assert.equal(all.filter((r) => !r.body.duplicate).length, 1)
  assert.equal(await paid(), 'PAID')
})

test('a signed event of another type is confirmed and ignored', async () => {
  const order = await t.place(customer, restaurant)
  const failed = { id: randomUUID(), type: 'payment.failed', data: { order_id: order.id, reason: 'card declined' } }
  assert.equal((await t.webhook(failed)).status, 200)
  assert.equal((await t.webhook(failed, 'wrong-secret')).status, 401)
  assert.equal((await t.api('GET', `/api/orders/${order.id}`, customer.token)).body.payment_status, 'PENDING')
})

test('a signed webhook counts with any content type', async () => {
  const { sign } = await import('../src/signature.ts')
  for (const type of ['text/plain', 'application/json; charset=utf-8', 'application/octet-stream']) {
    const order = await t.place(customer, restaurant)
    const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } })
    const headers = { 'x-signature': sign('whsec_test', raw), 'content-type': type }
    assert.equal((await t.api('POST', '/api/payments/webhook', undefined, raw, headers)).status, 200, type)
  }
})

test('a body changed after signing is rejected', async () => {
  const { sign } = await import('../src/signature.ts')
  const order = await t.place(customer, restaurant)
  const event = { id: 'evt_tampered', type: 'payment.succeeded', data: { order_id: order.id, amount: 1 } }
  const signature = sign('whsec_test', JSON.stringify(event))
  const tampered = JSON.stringify({ ...event, data: { ...event.data, amount: order.total } })
  assert.equal((await t.api('POST', '/api/payments/webhook', undefined, tampered, { 'x-signature': signature })).status, 401)
})

test('mock provider pays through the real webhook', async () => {
  const order = await t.place(customer, restaurant)
  const res = await t.api('POST', '/api/payments/mock', customer.token, { order_id: order.id })
  assert.equal(res.body.webhook_status, 200)
  assert.equal((await t.setStatus(order, restaurant, 'ACCEPTED')).status, 200)
})

test('eval actors work next to the date line', async () => {
  const res = await t.api('POST', '/api/eval/actors', undefined, { riders: 20, near: { lat: 0, lng: 179.999 } })
  assert.equal(res.body.riders.length, 20)
})

test('docs list every contract route', async () => {
  const { paths } = (await t.api('GET', '/docs/json')).body
  for (const path of [
    '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
    '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors',
  ]) assert.ok(paths[path], path)
  assert.deepEqual(Object.keys(paths['/api/orders/{id}/track'].get.responses['200'].content), ['text/event-stream'])
  assert.ok(paths['/api/payments/webhook'].post.parameters.some((p: any) => p.name === 'x-signature'))
})

test('the order list of a rider does not read the orders of everybody else', async () => {
  const { riders: [rider, other] } = (await t.actors({ riders: 2 })) as any
  await t.pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, rider_id, status, items, total, drop_lat, drop_lng, idempotency_key, request_hash, promised_at, placed_at, delivered_at)
     SELECT $1, $2, $3, 'DELIVERED', '[]', 100, 1, 1, 'old-' || n, '', now(), now() - n * interval '1 minute', now() FROM generate_series(1, 20000) n`,
    [customer.id, restaurant.id, other.id],
  )
  await t.pool.query('ANALYZE orders')
  const { query } = t.pool
  let sent: any[] = []
  t.pool.query = ((...args: any[]) => (query as any)(...(sent = args))) as typeof query
  assert.deepEqual((await t.api('GET', '/api/orders', rider.token)).body.orders, [])
  t.pool.query = query
  const { rows } = await t.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sent[0]}`, sent[1])
  const plan = rows[0]['QUERY PLAN'][0].Plan
  const pages = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
  assert.ok(pages < 50, `an empty answer read ${pages} pages`)
})
