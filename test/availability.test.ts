import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const OFFLINE = 1_500
const GRACE = 1_500
const t = await startApp('availability', 6, { RIDER_OFFLINE_MS: String(OFFLINE), RIDER_GRACE_MS: String(GRACE) })
const { redis } = await import('../src/redis.ts')
const near = { lat: 12.9716, lng: 77.5946 }
const farAway = { lat: near.lat + 0.2, lng: near.lng } // about 22 km

test('silent, distant and full riders get no offers', async () => {
  const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near, rider_capacity: 1 })) as any
  const online = async () => (await t.api('GET', `/api/riders/${rider.id}`, rider.token)).body.online
  // Longer than the 2 second retry of a waiting order, so dispatch looks at this rider at least once.
  const noOfferWhilePinging = async (at: object) => {
    for (let i = 0; i < 6; i++) {
      await t.ping(rider, at)
      await sleep(500)
      assert.equal((await t.offersOf(rider)).length, 0)
    }
  }
  await t.ping(rider, near)
  assert.equal(await online(), true)
  await sleep(OFFLINE + 100)
  assert.equal(await online(), false)

  const order = await t.readyOrder(customer, restaurant)
  await sleep(300)
  assert.equal((await t.offersOf(rider)).length, 0)
  await noOfferWhilePinging(farAway)

  // Back in range: the waiting order finds the rider without any new request.
  const offer = await until(async () => {
    await t.ping(rider, near)
    return (await t.offersOf(rider))[0]
  })
  assert.equal(offer.order_id, order.id)
  assert.equal((await t.accept(rider, offer.offer_id)).status, 200)
  await t.readyOrder(customer, restaurant)
  await noOfferWhilePinging(near)
})

/** Two riders and an order that the first one accepted. */
async function acceptedOrder(at: { lat: number; lng: number }) {
  const { riders: [first, second], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near: at })) as any
  await t.ping(first, at)
  const order = await t.readyOrder(customer, restaurant)
  // Pings go on until the offer is there, or a slow machine would lose the rider before that.
  const offer = await until(async () => (await t.ping(first, at)) && (await t.offersOf(first))[0])
  assert.equal((await t.accept(first, offer.offer_id)).status, 200)
  const riderNow = async () => (await t.api('GET', `/api/orders/${order.id}`, customer.token)).body.rider_id
  return { first, second, restaurant, customer, order, offer, riderNow }
}
const keepPinging = async (rider: { id: string; token: string }, at: object, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) await t.ping(rider, at)
}

test('a rider who disappears before pickup loses the order to the next rider', async () => {
  const at = { lat: 20, lng: 77 }
  const { first, second, customer, order, offer, riderNow } = await acceptedOrder(at)
  const stream = t.openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  await until(async () => stream.events[0]?.rider?.id === first.id)

  // Offline alone is not enough: a short loss of signal must not cost the order.
  await keepPinging(second, at, OFFLINE + 500)
  assert.equal(await riderNow(), first.id)

  const next = await until(async () => {
    await t.ping(second, at)
    return (await t.offersOf(second))[0]
  })
  assert.equal(next.order_id, order.id)
  assert.equal(await riderNow(), null)
  assert.equal((await t.setStatus(order, first, 'PICKED_UP')).status, 403)
  assert.equal((await t.accept(first, offer.offer_id)).body.error.code, 'OFFER_CLOSED')
  assert.equal((await t.accept(second, next.offer_id)).status, 200)
  // The first rider is back, but the customer only sees the new one.
  await t.ping(first, { lat: 20.01, lng: 77 })
  await t.ping(second, at)
  for (const status of ['PICKED_UP', 'DELIVERED']) assert.equal((await t.setStatus(order, second, status)).status, 200)
  await stream.finished
  const riders = stream.events.map((e) => e.rider?.id ?? null)
  assert.deepEqual(riders.filter((id, i) => id !== riders[i - 1]), [first.id, null, second.id])
  assert.ok(!stream.events.some((e) => e.rider?.location?.lat === 20.01))
})

test('collected food stays with its rider, and a Redis restart takes no orders away', async () => {
  const [collected, waiting] = await Promise.all([acceptedOrder({ lat: 30, lng: 77 }), acceptedOrder({ lat: 40, lng: 77 })])
  assert.equal((await t.setStatus(collected.order, collected.first, 'PICKED_UP')).status, 200)
  await redis.flushdb()
  await sleep(500)
  await keepPinging(waiting.first, { lat: 40, lng: 77 }, OFFLINE + GRACE + 1_500)
  assert.equal(await collected.riderNow(), collected.first.id)
  assert.equal(await waiting.riderNow(), waiting.first.id)
})

test('only an admin can cancel after pickup, which marks a refund and frees the rider', async () => {
  const { first, restaurant, customer, order } = await acceptedOrder({ lat: 45, lng: 77 })
  assert.equal((await t.setStatus(order, first, 'PICKED_UP')).status, 200)
  for (const actor of [customer, restaurant]) assert.equal((await t.setStatus(order, actor, 'CANCELLED')).status, 409)
  assert.equal((await t.setStatus(order, first, 'CANCELLED')).status, 403)

  const admin = (await t.api('POST', '/api/auth/login', undefined, { email: 'admin@test.dev', password: 'admin-password' })).body
  const { status, body } = await t.setStatus(order, admin, 'CANCELLED')
  assert.deepEqual([status, body.status, body.payment_status], [200, 'CANCELLED', 'REFUND_DUE'])
  assert.equal((await t.api('GET', `/api/riders/${first.id}`, first.token)).body.active_orders, 0)
  assert.equal((await t.setStatus(order, first, 'DELIVERED')).status, 409)
})

test('race: a pickup at the moment the order is taken back has one clear result', async () => {
  const { sweep } = await import('../src/dispatch.ts')
  const { tx } = await import('../src/db.ts')
  const cases = await Promise.all(Array.from({ length: 8 }, (_, i) => acceptedOrder({ lat: 50 + i, lng: 77 })))
  await sleep(OFFLINE + GRACE - 500) // just before the app gives up on these riders
  const ids = cases.map((c) => c.order.id)
  // Both sides wait for the same locks, then run into each other.
  const [pickups] = await tx(async (db) => {
    await db.query('SELECT 1 FROM orders WHERE id = ANY($1) FOR UPDATE', [ids])
    const waiting = cases.map((c) => t.setStatus(c.order, c.first, 'PICKED_UP'))
    await sleep(1_500)
    void Promise.all([sweep(), sweep()])
    await sleep(200)
    return [waiting]
  })
  const results = await Promise.all(pickups)
  await sleep(1_500)
  for (const [i, c] of cases.entries()) {
    const { body } = await t.api('GET', `/api/orders/${c.order.id}`, c.customer.token)
    if (results[i]!.status === 200) assert.deepEqual([body.status, body.rider_id], ['PICKED_UP', c.first.id])
    else assert.deepEqual([results[i]!.status, body.status, body.rider_id], [403, 'READY', null])
  }
})
