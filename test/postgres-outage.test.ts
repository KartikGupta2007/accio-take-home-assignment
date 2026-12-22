import assert from 'node:assert/strict'
import dns from 'node:dns'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, until } from './helpers.ts'
import { get, proxyTo, through } from './proxy.ts'

const target = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/postgres')
const proxy = await proxyTo(target)

// The app reaches Postgres by name, as on any container host. The name can stop resolving.
const HOST = 'postgres.internal'
let resolves = true
const realLookup = dns.lookup
dns.lookup = ((host: string, options: any, done: any) => {
  if (host !== HOST) return realLookup(host, options, done)
  if (!resolves) return done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }))
  return options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
}) as typeof dns.lookup

const t = await startApp('postgres_outage', 9, { DATABASE_URL: through(target, proxy.port, '/tomato_test_postgres_outage', HOST) })
after(() => proxy.down())
const { restaurants: [restaurant], customers: [customer] } = (await t.actors({})) as any

test('requests wait while the name of the Postgres host does not resolve', async () => {
  const order = await t.place(customer, restaurant)
  resolves = false
  proxy.cut()
  const answers = Array.from({ length: 5 }, () => get(`${t.url}/api/orders/${order.id}`, customer.token, 15_000))
  await sleep(1_000)
  resolves = true
  assert.deepEqual(await Promise.all(answers), [200, 200, 200, 200, 200])
})

test('an open stream survives a Postgres outage of 12 seconds', async () => {
  const { redis } = await import('../src/redis.ts')
  const order = await t.place(customer, restaurant)
  const stream = t.openStream(`/api/orders/${order.id}/track?token=${customer.token}`)
  await until(async () => stream.events.length)
  await proxy.down()
  await redis.publish(`order:${order.id}`, '') // makes the stream read the order now, as its timer would
  await sleep(12_000)
  await proxy.up()
  await t.pay(order)
  await t.setStatus(order, restaurant, 'ACCEPTED')
  await until(async () => stream.events.at(-1).status === 'ACCEPTED', 2_000)
  await t.setStatus(order, customer, 'CANCELLED')
  await stream.finished
})

test('requests recover when the host behind the open connections vanishes', async () => {
  const order = await t.place(customer, restaurant)
  const read = () => get(`${t.url}/api/orders/${order.id}`, customer.token, 12_000)
  // Opens all 20 connections of the pool, as under load.
  await Promise.all(Array.from({ length: 25 }, () => t.pool.query('SELECT pg_sleep(0.1)')))
  proxy.vanish()
  await Promise.all(Array.from({ length: 25 }, read))
  assert.equal(await read(), 200)
})
