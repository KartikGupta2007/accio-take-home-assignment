import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const TTL = 1_500
const t = await startApp('dispatch', 2, { OFFER_TTL_MS: String(TTL) })

// Each test uses its own city, so riders of one test are never near orders of another.
let city = 0
const newCity = () => ({ lat: 10 + city++, lng: 77 })
const north = (at: { lat: number; lng: number }, meters: number) => ({ lat: at.lat + meters / 111_320, lng: at.lng })
const orderOf = async (id: string) => (await t.pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0]
const firstOffer = (rider: any, orderId?: string) =>
  until(async () => (await t.offersOf(rider)).find((o) => !orderId || o.order_id === orderId))

test('the nearest rider gets the offer, delivers, and frees the slot', async () => {
  const near = newCity()
  const { riders: [far, close], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  await t.ping(far, north(near, 900))
  await t.ping(close, north(near, 100))
  const order = await t.readyOrder(customer, restaurant)
  const offer = await firstOffer(close)
  assert.equal(offer.order_id, order.id)
  assert.equal((await t.offersOf(far)).length, 0)

  assert.equal((await t.setStatus(order, close, 'PICKED_UP')).status, 403)
  // Axios sends a content type with an empty body.
  const like = { method: 'POST', headers: { authorization: `Bearer ${far.token}`, 'content-type': 'application/x-www-form-urlencoded' } }
  assert.equal((await fetch(`${t.url}/api/riders/${far.id}/offers/${offer.offer_id}/accept`, like)).status, 404)
  assert.equal((await t.accept(far, offer.offer_id)).status, 404)
  assert.equal((await t.accept(close, offer.offer_id)).status, 200)
  assert.deepEqual((await t.accept(close, offer.offer_id)).body.error.details, { status: 'ACCEPTED' }) // only one accept ever succeeds
  assert.equal((await orderOf(order.id)).rider_id, close.id)
  assert.equal((await t.setStatus(order, close, 'PICKED_UP')).status, 200)
  assert.equal((await t.setStatus(order, close, 'DELIVERED')).status, 200)
  assert.equal((await t.setStatus(order, close, 'DELIVERED')).status, 409)
  assert.equal((await t.api('GET', `/api/riders/${close.id}`, close.token)).body.active_orders, 0)
})

test('a late accept gets 409 and the offer moves to the next rider', async () => {
  const near = newCity()
  const { riders: [second, first], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  await t.ping(second, north(near, 500))
  await t.ping(first, north(near, 50))
  const order = await t.readyOrder(customer, restaurant)
  const missed = await firstOffer(first)
  await sleep(TTL)
  const late = await t.accept(first, missed.offer_id)
  assert.equal(late.status, 409)
  assert.equal(late.body.error.code, 'OFFER_EXPIRED')
  const next = await firstOffer(second, order.id)
  assert.equal((await t.accept(second, next.offer_id)).status, 200)
  assert.equal((await orderOf(order.id)).rider_id, second.id)
})

test('a declined offer moves on at once', async () => {
  const near = newCity()
  const { riders: [second, first], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  await t.ping(second, north(near, 500))
  await t.ping(first, north(near, 50))
  await t.readyOrder(customer, restaurant)
  const offer = await firstOffer(first)
  assert.equal((await t.api('POST', `/api/riders/${first.id}/offers/${offer.offer_id}/decline`, first.token)).status, 200)
  assert.equal((await t.accept(first, offer.offer_id)).body.error.code, 'OFFER_CLOSED')
  await firstOffer(second)
  assert.equal((await t.offersOf(first)).length, 0)
})

test('cancelling withdraws the live offer', async () => {
  const near = newCity()
  const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near })) as any
  await t.ping(rider, near)
  const order = await t.readyOrder(customer, restaurant)
  const offer = await firstOffer(rider)
  assert.equal((await t.setStatus(order, restaurant, 'CANCELLED')).status, 200)
  assert.equal((await t.offersOf(rider)).length, 0)
  assert.equal((await t.accept(rider, offer.offer_id)).status, 409)
})

test('a second order from the same restaurant is batched to the rider on that route', async () => {
  const near = newCity()
  const { riders: [idle, busy], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  const drop = north(near, 2_000)
  await t.ping(idle, north(near, 700))
  await t.ping(busy, north(near, 100))
  const first = await t.readyOrder(customer, restaurant, { drop })
  await t.accept(busy, (await firstOffer(busy, first.id)).offer_id)
  // The idle rider is now closer, but the busy one passes this restaurant and this street anyway.
  await t.ping(busy, north(near, 800))
  await t.ping(idle, north(near, 300))
  const second = await t.readyOrder(customer, restaurant, { drop: north(drop, 300) })
  const offer = await firstOffer(busy, second.id)
  assert.equal(offer.batched, true)

  const eta = async () => (await t.api('GET', `/api/orders/${second.id}`, customer.token)).body.eta_seconds
  await t.accept(busy, offer.offer_id)
  for (const order of [first, second]) await t.setStatus(order, busy, 'PICKED_UP')
  const withStop = await eta()
  await t.setStatus(first, busy, 'DELIVERED')
  assert.ok(Math.abs(withStop - (await eta()) - 120) <= 1) // the first drop is on the way, so it costs only the handover
})

test('without a drop there is no shared route, so the nearest rider gets the offer', async () => {
  const near = newCity()
  const { riders: [busy, idle], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 2, near })) as any
  await t.ping(busy, north(near, 100))
  await t.ping(idle, north(near, 700))
  const first = await t.readyOrder(customer, restaurant)
  await t.accept(busy, (await firstOffer(busy, first.id)).offer_id)
  await t.ping(busy, north(near, 900))
  await t.ping(idle, north(near, 100))
  const second = await t.readyOrder(customer, restaurant)
  const offers = await until(async () => {
    const { rows } = await t.pool.query('SELECT rider_id, batched FROM offers WHERE order_id = $1 ORDER BY created_at', [second.id])
    return rows.length > 0 && rows
  })
  assert.deepEqual(offers[0], { rider_id: idle.id, batched: false })
})

for (const freedBy of ['a delivery', 'a cancellation', 'a decline'])
  test(`a slot freed by ${freedBy} goes to the order that waited longest nearby, not to the newest`, async () => {
    const near = newCity()
    const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near, rider_capacity: 1 })) as any
    // Older orders that no rider can reach must not stand in the way.
    const { restaurants: [remote] } = (await t.actors({ near: newCity() })) as any
    const stuck = await Promise.all(Array.from({ length: 6 }, () => t.readyOrder(customer, remote)))
    await t.ping(rider, near)
    const busy = await t.readyOrder(customer, restaurant)
    const offer = await firstOffer(rider, busy.id)
    if (freedBy !== 'a decline') await t.accept(rider, offer.offer_id)
    if (freedBy === 'a delivery') await t.setStatus(busy, rider, 'PICKED_UP')

    const old = await t.readyOrder(customer, restaurant)
    const fresh = await t.place(customer, restaurant)
    await t.pay(fresh)
    await t.setStatus(fresh, restaurant, 'ACCEPTED')
    // Right after a failed try, the old order sleeps for 2 seconds. The slot becomes free in that time.
    await until(async () => {
      const { rows } = await t.pool.query(`SELECT 1 FROM orders WHERE id = $1 AND next_dispatch_at > now() + interval '1.5 seconds'`, [old.id])
      return rows.length
    })
    if (freedBy === 'a delivery') await t.setStatus(busy, rider, 'DELIVERED')
    if (freedBy === 'a cancellation') await t.setStatus(busy, restaurant, 'CANCELLED')
    if (freedBy === 'a decline') await t.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/decline`, rider.token)
    await t.setStatus(fresh, restaurant, 'READY')
    const next = await until(async () => (await t.offersOf(rider)).find((o) => o.order_id !== busy.id))
    assert.equal(next.order_id, old.id)
  })

test('surge widens the search when orders outnumber riders', async () => {
  const near = newCity()
  const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near, rider_capacity: 5 })) as any
  await t.ping(rider, north(near, 7_000)) // outside the normal 5 km
  await Promise.all(Array.from({ length: 6 }, () => t.readyOrder(customer, restaurant)))
  await t.ping(rider, north(near, 7_000))
  const offer = await firstOffer(rider)
  assert.ok(offer.surge > 1)
})
