import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Redis } from 'ioredis'
import { startApp, until } from './helpers.ts'
import { get, proxyTo, through } from './proxy.ts'

const DB = 10
const target = new URL(process.env.TEST_REDIS_URL ?? 'redis://localhost:6379')
const proxy = await proxyTo(target)
const t = await startApp('redis_outage', DB, { REDIS_URL: through(target, proxy.port, `/${DB}`) })
const direct = new Redis(through(target, Number(target.port || 6379), `/${DB}`, target.hostname))
after(async () => {
  await direct.quit()
  await proxy.down()
})

const near = { lat: 12.9716, lng: 77.5946 }
const { riders: [rider], restaurants: [restaurant], customers: [customer] } = (await t.actors({ riders: 1, near })) as any

/** The real server in its own process, for tests about the end of a process. */
async function startServer() {
  const child = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, PORT: '0', LOG_LEVEL: 'info' } })
  after(() => child.kill('SIGKILL'))
  let stdout = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.resume()
  const port = await until(async () => /127\.0\.0\.1:(\d+)/.exec(stdout)?.[1])
  return { child, url: `http://127.0.0.1:${port}`, exited: new Promise<number | null>((done) => child.once('exit', done)) }
}

test('a status change reaches the stream at once when the subscriber was reconnecting', async () => {
  const order = await t.place(customer, restaurant)
  await t.pay(order)
  const stream = t.openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  await until(async () => stream.events.length)
  await direct.call('CLIENT', 'KILL', 'TYPE', 'pubsub')
  await t.setStatus(order, restaurant, 'ACCEPTED')
  await until(async () => stream.events.at(-1).status === 'ACCEPTED', 2_000)
  await t.setStatus(order, customer, 'CANCELLED')
  await stream.finished
})

test('while Redis is away requests still get an answer, and afterwards everything is back at once', async () => {
  const order = await t.place(customer, restaurant)
  const held = await t.readyOrder(customer, restaurant)
  const offer = await until(async () => (await t.ping(rider, near)) && (await t.offersOf(rider))[0])
  await t.accept(rider, offer.offer_id)
  const read = (ms: number) => get(`${t.url}/api/orders/${order.id}`, customer.token, ms)
  await proxy.down()
  const away = sleep(14_000)
  assert.equal(await read(2_000), 200) // needs only Postgres
  // Saved in Postgres, so it must not end in an error. The rider would try again and get 409.
  const from = Date.now()
  for (const status of ['PICKED_UP', 'DELIVERED']) assert.equal((await t.setStatus(held, rider, status)).status, 200)
  assert.equal((await t.pay(order)).status, 200)
  assert.ok(Date.now() - from < 5_000, `three writes took ${Date.now() - from} ms`)
  const lost = await t.ping(rider, near) // needs Redis
  assert.deepEqual([lost.status, lost.body.error?.code], [503, 'UNAVAILABLE'])
  await away
  await proxy.up()
  await until(async () => (await read(2_000)) === 200, 2_000)
  assert.equal((await t.ping(rider, near)).status, 200)
  const ready = Date.now()
  await t.readyOrder(customer, restaurant)
  await until(async () => (await t.offersOf(rider))[0])
  assert.ok(Date.now() - ready < 3_000, `the offer took ${Date.now() - ready} ms`)
})

test('requests recover when the host behind the open connections vanishes', async () => {
  proxy.vanish()
  assert.equal((await t.ping(rider, near)).status, 200)
})

test('a deploy lets running requests finish and ends the streams', async () => {
  const server = await startServer()
  const [order, followed] = [await t.place(customer, restaurant), await t.place(customer, restaurant)]
  const headers = { authorization: `Bearer ${customer.token}` }
  const stream = await fetch(`${server.url}/api/orders/${followed.id}/track`, { headers })
  const db = await t.pool.connect()
  await db.query('BEGIN')
  await db.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [order.id])
  const cancelling = fetch(`${server.url}/api/orders/${order.id}/status`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'CANCELLED' }),
  }).then((r) => r.status, (err) => err.cause?.code)
  await sleep(300)
  server.child.kill('SIGTERM')
  await sleep(300)
  await db.query('COMMIT')
  db.release()
  assert.equal(await cancelling, 200)
  assert.match(await stream.text(), /snapshot/) // throws when the stream is cut instead of ended
  assert.equal(await Promise.race([server.exited, sleep(5_000)]), 0)
})

test('SIGTERM ends the process even while Redis is away', async () => {
  const server = await startServer()
  await proxy.down()
  await sleep(500)
  server.child.kill('SIGTERM')
  const code = await Promise.race([server.exited, sleep(15_000, 'still running')])
  await proxy.up()
  assert.notEqual(code, 'still running')
})
