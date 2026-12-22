import assert from 'node:assert/strict'
import { test } from 'node:test'
import { etaSeconds } from '../src/geo.ts'
import { startApp, until } from './helpers.ts'

const t = await startApp('tracking', 3)
const near = { lat: 12.9716, lng: 77.5946 }
const north = (meters: number) => ({ lat: near.lat + meters / 111_320, lng: near.lng })

function openStream(path: string, headers: Record<string, string> = {}) {
  const events: any[] = []
  const state = { events, ended: false }
  const finished = (async () => {
    const res = await fetch(t.url + path, { headers })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type')!, /text\/event-stream/)
    let buffer = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (buffer + chunk).split('\n\n')
      buffer = parts.pop()!
      for (const part of parts) {
        assert.doesNotMatch(part, /^event:/m) // EventSource.onmessage ignores named events
        events.push(JSON.parse(part.split('data: ')[1]!))
      }
    }
    state.ended = true
  })()
  return Object.assign(state, { finished })
}

test('the ETA counts the other stops of the rider', () => {
  const at = (meters: number) => north(meters)
  const base = { pickup: at(0), prep_minutes: 15, accepted_at: null, rider: at(0) }
  const near = { ...base, status: 'PICKED_UP', drop: at(1_000) }
  const far = { ...base, status: 'PICKED_UP', drop: at(-2_000) }
  const [nearAlone, farAlone] = [etaSeconds(near)!, etaSeconds(far)!]
  assert.equal(etaSeconds({ ...near, other_orders: [far] }), nearAlone) // the near drop comes first
  // Out to the near drop and back, 2 minutes at the door, then the trip itself.
  assert.ok(Math.abs(etaSeconds({ ...far, other_orders: [near] })! - (2 * nearAlone + 120 + farAlone)) <= 2)
  // Two orders that wait at one restaurant are collected in one stop.
  const waiting = { ...near, status: 'READY' }
  assert.equal(etaSeconds({ ...waiting, other_orders: [{ ...far, status: 'READY' }] }), etaSeconds(waiting))
})

test('the customer sees status, rider movement and a shrinking ETA', async () => {
  const { riders: [rider], restaurants: [restaurant], customers: [customer, stranger] } = (await t.actors({ riders: 1, customers: 2, near })) as any
  await t.ping(rider, north(1_000))
  const order = await t.place(customer, restaurant, { drop: north(-3_000) })
  assert.equal((await t.api('GET', `/api/orders/${order.id}/track`, stranger.token)).status, 403)
  assert.equal((await t.api('GET', `/api/orders/${order.id}/track`)).status, 401)

  const byHeader = openStream(`/api/orders/${order.id}/track`, { authorization: `Bearer ${customer.token}` })
  const byQuery = openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  await until(async () => byHeader.events.length && byQuery.events.length)
  assert.equal(byHeader.events[0].type, 'snapshot')
  assert.equal(byHeader.events[0].rider, null)

  await t.pay(order)
  await t.setStatus(order, restaurant, 'ACCEPTED')
  await t.setStatus(order, restaurant, 'READY')
  const offer = await until(async () => (await t.offersOf(rider))[0])
  await t.accept(rider, offer.offer_id)
  await until(async () => byHeader.events.some((e) => e.rider?.id === rider.id))
  await t.setStatus(order, rider, 'PICKED_UP')
  await until(async () => byHeader.events.at(-1).status === 'PICKED_UP')

  for (const meters of [0, -1_000, -2_000, -2_900]) {
    await t.ping(rider, north(meters))
    await until(async () => Math.abs((byHeader.events.at(-1).rider.location?.lat ?? 0) - north(meters).lat) < 1e-9)
  }
  const etas = byHeader.events.filter((e) => e.type === 'location').map((e) => e.eta_seconds)
  assert.deepEqual(etas, etas.toSorted((a, b) => b - a))
  assert.ok(etas.at(-1) === 60 && etas[0] > 300, `ETAs were ${etas}`)

  await t.setStatus(order, rider, 'DELIVERED')
  await Promise.all([byHeader.finished, byQuery.finished])
  assert.equal(byHeader.events.at(-1).status, 'DELIVERED')
  assert.equal(byHeader.events.at(-1).eta_seconds, 0)
  assert.equal(byHeader.events.at(-1).rider.location, null)
  // A new viewer still gets the final state. A reconnect that has seen it is told to stop.
  const late = openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  await late.finished
  assert.deepEqual(late.events.map((e) => e.status), ['DELIVERED'])
  const again = await fetch(`${t.url}/api/orders/${order.id}/track?token=${customer.token}`, { headers: { 'last-event-id': 'DELIVERED' } })
  assert.equal(again.status, 204)

  const statuses = byQuery.events.map((e) => e.status).filter((s, i, all) => s !== all[i - 1])
  assert.deepEqual(statuses, ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'])
})
