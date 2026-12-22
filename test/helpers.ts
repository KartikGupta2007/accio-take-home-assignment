import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Redis } from 'ioredis'
import pg from 'pg'

const SECRET = 'whsec_test'

/** Gives each test file its own database and Redis index, so files can run in parallel. */
export async function startApp(name: string, redisDb: number, env: Record<string, string> = {}) {
  const pgUrl = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/postgres')
  const redisUrl = `${process.env.TEST_REDIS_URL ?? 'redis://localhost:6379'}/${redisDb}`
  const database = `tomato_test_${name}`
  const admin = new pg.Client({ connectionString: pgUrl.href })
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.query(`CREATE DATABASE ${database}`)
  await admin.end()
  pgUrl.pathname = `/${database}`
  const flush = new Redis(redisUrl)
  await flush.flushdb()
  await flush.quit()

  Object.assign(process.env, {
    DATABASE_URL: pgUrl.href,
    REDIS_URL: redisUrl,
    JWT_SECRET: 'test-secret-test-secret-test-secret',
    WEBHOOK_SECRET: SECRET,
    EVAL_HOOKS: 'true',
    ADMIN_EMAIL: 'admin@test.dev',
    ADMIN_PASSWORD: 'admin-password',
    GROQ_API_KEYS: '',
    LOG_LEVEL: 'fatal',
    ...env,
  })
  // Imported late, because the config is read once on import.
  const [{ buildApp }, { ensureAdmin }, { migrate, pool }, dispatcher, { closeRedis }, { sign }] = await Promise.all([
    import('../src/app.ts'),
    import('../src/auth.ts'),
    import('../src/db.ts'),
    import('../src/dispatch.ts'),
    import('../src/redis.ts'),
    import('../src/signature.ts'),
  ])
  await migrate()
  await ensureAdmin()
  const app = await buildApp()
  const stop = await dispatcher.startDispatcher()
  const url = await app.listen({ port: 0, host: '127.0.0.1' })
  after(async () => {
    await app.close()
    await stop()
    await dispatcher.closeQueues()
    await closeRedis()
    await pool.end()
  })

  async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const res = await fetch(url + path, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(raw && { 'content-type': 'application/json' }), ...headers },
      body: raw,
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  type Actor = { id: string; token: string }
  const actors = async (n: { riders?: number; restaurants?: number; customers?: number; near?: object; rider_capacity?: number }) => {
    const res = await api('POST', '/api/eval/actors', undefined, { restaurants: 1, customers: 1, ...n })
    return res.body as { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] }
  }
  const place = async (customer: Actor, restaurant: Actor, extra: object = {}) => {
    const body = { restaurant_id: restaurant.id, items: [{ name: 'Soup', qty: 2, price: 99.5 }], ...extra }
    return (await api('POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() })).body
  }
  const webhook = (event: object, secret = SECRET, t?: number) => {
    const raw = JSON.stringify(event)
    return api('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(secret, raw, t) })
  }
  const pay = (order: { id: string; total: number }, id = `evt_${randomUUID()}`) =>
    webhook({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } })
  const setStatus = (order: { id: string }, actor: { token: string }, status: string) =>
    api('POST', `/api/orders/${order.id}/status`, actor.token, { status })
  const ping = (rider: Actor, at: object) => api('POST', `/api/riders/${rider.id}/location`, rider.token, at)
  const offersOf = async (rider: Actor) => (await api('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers as any[]
  const accept = (rider: Actor, offerId: string) => api('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token)
  const readyOrder = async (customer: Actor, restaurant: Actor, extra: object = {}) => {
    const order = await place(customer, restaurant, extra)
    await pay(order)
    await setStatus(order, restaurant, 'ACCEPTED')
    await setStatus(order, restaurant, 'READY')
    return order as { id: string; total: number }
  }
  function openStream(path: string, headers: Record<string, string> = {}) {
    const events: any[] = []
    const state = { events, ended: false }
    const finished = (async () => {
      const res = await fetch(url + path, { headers })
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
  return { url, pool, api, actors, place, webhook, pay, setStatus, ping, offersOf, accept, readyOrder, openStream }
}

export async function until<T>(check: () => Promise<T | undefined | null | false>, ms = 8_000): Promise<T> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(50)
  }
  throw new Error('Timed out waiting for a condition')
}
