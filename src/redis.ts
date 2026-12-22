import { Redis } from 'ioredis'
import { config } from './config.ts'

// family 0 allows IPv6, which Railway's private network uses.
const connect = () => {
  const client = new Redis(config.REDIS_URL, { family: 0 })
  client.on('error', (err) => console.error('redis:', err.message))
  return client
}

export const redis = connect()
const subscriber = connect()

const listeners = new Map<string, Set<(message: string) => void>>()
subscriber.on('message', (channel, message) => listeners.get(channel)?.forEach((fn) => fn(message)))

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
  redis.publish(`order:${orderId}`, '').catch((err) => console.error('announce failed', err))

export const closeRedis = () => Promise.all([redis.quit(), subscriber.quit()])
