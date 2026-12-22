import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'

const OFFLINE = 1_500
const t = await startApp('availability', 6, { RIDER_OFFLINE_MS: String(OFFLINE) })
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
