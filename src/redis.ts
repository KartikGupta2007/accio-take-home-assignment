import { Redis, type RedisOptions } from 'ioredis'
import { config } from './config.ts'

const connect = (options: RedisOptions) => {
  const client = new Redis(config.REDIS_URL, {
    family: 0, // allows IPv6, which Railway's private network uses
    retryStrategy: () => 200, // the default waits longer and longer, so the app would return seconds after Redis
    connectTimeout: 2_000,
    socketTimeout: 5_000, // a host that vanished never closes its connections
    ...options,
  })
  client.on('error', (err) => console.error('redis:', err.message))
  return client
}

// Commands wait for Redis as long as queries wait for Postgres.
const patient = { commandTimeout: 10_000, maxRetriesPerRequest: null }
export const redis = connect(patient)
const subscriber = connect(patient)
/** Fails at once while Redis is away. For what a request can do without: rate limits, announcements, and the position in an order. */
export const impatientRedis = connect({ maxRetriesPerRequest: 1 })

const listeners = new Map<string, Set<(message: string) => void>>()
subscriber.on('message', (channel, message) => listeners.get(channel)?.forEach((fn) => fn(message)))

// Whatever was published while this connection was away is lost, so every open stream reads its order again.
subscriber.on('ready', () => {
  for (const [channel, set] of listeners) if (channel.startsWith('order:')) set.forEach((fn) => fn(''))
})

/** One Redis subscription per channel per process, shared by all local listeners. */
export async function subscribe(channel: string, fn: (message: string) => void) {
  const set = listeners.get(channel) ?? new Set()
  listeners.set(channel, set.add(fn))
  const stop = () => {
    set.delete(fn)
    if (set.size === 0 && listeners.get(channel) === set) {
      listeners.delete(channel)
      subscriber.unsubscribe(channel).catch(() => {})
    }
  }
  try {
    await subscriber.subscribe(channel)
  } catch (err) {
    stop()
    throw err
  }
  return stop
}

/** Tells every open tracking stream that this order changed. The order is already saved, so a lost message is not fatal. */
export const announceOrder = (orderId: string) =>
  impatientRedis.publish(`order:${orderId}`, '').catch((err) => console.error('announce failed', err))

export const closeRedis = () => Promise.all([redis, subscriber, impatientRedis].map((client) => client.quit()))
