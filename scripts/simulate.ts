// Drives a running server the way the graders do and audits the result.
// npm run simulate -- --url http://localhost:3000 --riders 100 --orders 200 --seconds 60
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { type LatLng, offset } from '../src/geo.ts'
import { sign } from '../src/signature.ts'

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    riders: { type: 'string', default: '100' },
    orders: { type: 'string', default: '200' },
    restaurants: { type: 'string', default: '10' },
    customers: { type: 'string', default: '50' },
    capacity: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '60' }, // orders are placed evenly over this window
    ignore: { type: 'string', default: '0.1' }, // share of offers that riders let time out during the first 20 seconds
    secret: { type: 'string', default: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
})
const count = (name: 'riders' | 'orders' | 'restaurants' | 'customers' | 'capacity' | 'seconds') => Number(args[name])
const CENTER: LatLng = { lat: 12.9716, lng: 77.5946 }
const WATCHED = 20

type Actor = { id: string; token: string }
type Track = { restaurant: Actor; customer: Actor; readyAt: number; offeredAt?: number; assignedAt?: number; winners: string[] }

const orders = new Map<string, Track>()
const latencies: number[] = []
const unexpected: string[] = []
const started = Date.now()
let requests = 0
let delivered = 0
let stolen = 0
let overCapacity = 0
let done = false

/** macOS refuses bursts of more than 128 new connections. Those requests never reached the server, so they are sent again. */
async function connect(url: string, init: RequestInit, tries = 10): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (err) {
    if (tries === 0 || (err as { cause?: { code?: string } }).cause?.code !== 'ECONNRESET') throw err
    await sleep(50 + Math.random() * 100)
    return connect(url, init, tries - 1)
  }
}

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  const started = performance.now()
  const res = await connect(args.url + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw,
    signal: AbortSignal.timeout(30_000),
  })
  const json: any = await res.json()
  latencies.push(performance.now() - started)
  requests++
  return { status: res.status, json }
}

async function must(expected: number, ...call: Parameters<typeof api>) {
  const res = await api(...call)
  if (res.status !== expected) throw new Error(`${call[0]} ${call[1]} returned ${res.status}: ${JSON.stringify(res.json)}`)
  return res.json
}

async function placeOrder(customer: Actor, restaurant: Actor) {
  const body = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Tomato soup', qty: 1 + Math.floor(Math.random() * 3), price: 149.5 }],
    drop: offset(CENTER, 500 + Math.random() * 2_500, Math.random() * 2 * Math.PI),
  }
  const key = { 'idempotency-key': randomUUID() }
  // Every order is sent twice at once, as an impatient client would.
  const [a, b] = await Promise.all([api('POST', '/api/orders', customer.token, body, key), api('POST', '/api/orders', customer.token, body, key)])
  if (a.json.id !== b.json.id) unexpected.push(`duplicate order: ${JSON.stringify([a, b])}`)
  const { id, total } = a.json
  const track: Track = { restaurant, customer, readyAt: 0, winners: [] }
  orders.set(id, track)

  const event = JSON.stringify({ id: `evt_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: total } })
  await must(200, 'POST', '/api/payments/webhook', undefined, event, { 'x-signature': sign(args.secret, event) })
  await must(200, 'POST', `/api/orders/${id}/status`, restaurant.token, { status: 'ACCEPTED' })
  track.readyAt = Date.now()
  await must(200, 'POST', `/api/orders/${id}/status`, restaurant.token, { status: 'READY' })
}

async function runRider(rider: Actor, capacity: number, others: Actor[]) {
  const rivals = others.filter((r) => r.id !== rider.id)
  let position = offset(CENTER, Math.random() * 3_000, Math.random() * 2 * Math.PI)
  let lastPing = 0
  const ignored = new Set<string>()
  const carrying: { id: string; pickup: LatLng; drop: LatLng; pickedUp: boolean; ticks: number }[] = []
  await sleep(Math.random() * 1_000)

  while (!done) {
    const tick = sleep(1_000)
    try {
      const job = carrying[0]
      if (job) {
        const target = job.pickedUp ? job.drop : job.pickup
        position = { lat: position.lat + (target.lat - position.lat) * 0.4, lng: position.lng + (target.lng - position.lng) * 0.4 }
      }
      if (Date.now() - lastPing >= 5_000) {
        lastPing = Date.now()
        await must(200, 'POST', `/api/riders/${rider.id}/location`, rider.token, position)
      }
      const { offers } = await must(200, 'GET', `/api/riders/${rider.id}/offers`, rider.token)
      for (const offer of offers) {
        const track = orders.get(offer.order_id)
        if (!track || ignored.has(offer.offer_id)) continue
        track.offeredAt ??= Date.now()
        if (Date.now() - started < 20_000 && Math.random() < Number(args.ignore)) {
          ignored.add(offer.offer_id)
          continue
        }
        // Three calls race: the rider twice, and another rider who tries to take the same offer.
        const thief = rivals[Math.floor(Math.random() * rivals.length)]
        const [first, second, theft] = await Promise.all([
          api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token),
          api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token),
          thief && api('POST', `/api/riders/${thief.id}/offers/${offer.offer_id}/accept`, thief.token),
        ])
        if (theft?.status === 200) stolen++
        const wins = [first, second].filter((r) => r.status === 200)
        track.winners.push(...wins.map(() => rider.id))
        if (wins.length) {
          track.assignedAt = Date.now()
          carrying.push({ id: offer.order_id, pickup: offer.pickup, drop: offer.drop, pickedUp: false, ticks: 0 })
          if (carrying.length > capacity) overCapacity++
        }
      }
      if (job && ++job.ticks % 4 === 0) {
        if (!job.pickedUp) {
          // One stop at the restaurant collects every order that waits there.
          for (const c of carrying.filter((o) => !o.pickedUp && o.pickup.lat === job.pickup.lat && o.pickup.lng === job.pickup.lng)) {
            await must(200, 'POST', `/api/orders/${c.id}/status`, rider.token, { status: 'PICKED_UP' })
            c.pickedUp = true
          }
        } else {
          await must(200, 'POST', `/api/orders/${job.id}/status`, rider.token, { status: 'DELIVERED' })
          carrying.shift()
          delivered++
        }
      }
    } catch (err) {
      unexpected.push(String(err))
    }
    await tick
  }
}

type Watched = { types: Set<string>; statuses: string[]; etas: number[] }
async function watch(orderId: string, customer: Actor): Promise<Watched> {
  const seen: Watched = { types: new Set(), statuses: [], etas: [] }
  const res = await connect(`${args.url}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${customer.token}` } })
  let buffer = ''
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    const events = buffer.split('\n\n')
    buffer = events.pop()!
    for (const event of events) {
      const data = JSON.parse(event.split('data: ')[1]!)
      seen.types.add(data.type)
      if (seen.statuses.at(-1) !== data.status) seen.statuses.push(data.status)
      if (data.eta_seconds !== null) seen.etas.push(data.eta_seconds)
    }
  }
  return seen
}

const percentile = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] ?? NaN

const actors = await must(200, 'POST', '/api/eval/actors', undefined, {
  riders: count('riders'),
  restaurants: count('restaurants'),
  customers: count('customers'),
  near: CENTER,
  rider_capacity: count('capacity'),
})
console.log(`${args.riders} riders, ${args.orders} orders in ${args.seconds}s against ${args.url}`)
const riders = actors.riders.map((r: Actor) => runRider(r, count('capacity'), actors.riders))
const watchers: Promise<Watched>[] = []

const total = count('orders')
await Promise.all(
  Array.from({ length: total }, async (_, i) => {
    await sleep((i / total) * count('seconds') * 1_000)
    const customer = actors.customers[i % actors.customers.length]
    try {
      await placeOrder(customer, actors.restaurants[i % actors.restaurants.length])
    } catch (err) {
      unexpected.push(String(err))
    }
    const placed = [...orders].find(([, t]) => t.customer === customer)
    if (i < WATCHED && placed) watchers.push(watch(placed[0], customer))
  }),
)
const deadline = Date.now() + 100_000
while (delivered < total && Date.now() < deadline) await sleep(250)
done = true
await Promise.all(riders)

const tracks = [...orders.values()]
const final = await Promise.all([...orders].map(async ([id, t]) => (await must(200, 'GET', `/api/orders/${id}`, t.customer.token)).status))
const watched = await Promise.race([Promise.all(watchers), sleep(5_000, [] as Watched[])])
const waits = (key: 'offeredAt' | 'assignedAt') => tracks.flatMap((t) => (t[key] ? [(t[key]! - t.readyAt) / 1_000] : []))
const complete = watched.filter((w) => w.statuses.at(-1) === 'DELIVERED' && w.types.has('location') && w.etas.at(-1) === 0)

const checks: [string, boolean, string][] = [
  ['no order went to two riders', tracks.every((t) => t.winners.length <= 1) && stolen === 0, `${tracks.filter((t) => t.winners.length > 1).length} double, ${stolen} stolen`],
  ['no rider went over capacity', overCapacity === 0, `${overCapacity} times`],
  ['every order was delivered', final.length === total && final.every((s) => s === 'DELIVERED'), `${final.filter((s) => s === 'DELIVERED').length}/${total}`],
  ['tracking streams were complete', complete.length === Math.min(WATCHED, total), `${complete.length}/${Math.min(WATCHED, total)}`],
  ['no unexpected responses', unexpected.length === 0, `${unexpected.length}`],
]
console.log(`finished in ${Math.round((Date.now() - started) / 1_000)}s, ${requests} requests`)
console.log(`READY to first offer seen: p50 ${percentile(waits('offeredAt'), 0.5).toFixed(2)}s, p95 ${percentile(waits('offeredAt'), 0.95).toFixed(2)}s`)
console.log(`READY to assigned:         p50 ${percentile(waits('assignedAt'), 0.5).toFixed(2)}s, p95 ${percentile(waits('assignedAt'), 0.95).toFixed(2)}s`)
console.log(`API latency:               p50 ${percentile(latencies, 0.5).toFixed(0)}ms, p95 ${percentile(latencies, 0.95).toFixed(0)}ms, max ${Math.max(...latencies).toFixed(0)}ms`)
for (const [name, ok, detail] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${detail})`)
for (const line of [...new Set(unexpected)].slice(0, 5)) console.log('  ', line)
process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
