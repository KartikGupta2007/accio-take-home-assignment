import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { config } from './config.ts'

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number)
pg.types.setTypeParser(pg.types.builtins.INT8, Number)

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 20,
  connectionTimeoutMillis: 5_000,
  query_timeout: 10_000, // a host that vanished never closes its connections
})
pool.on('error', (err) => console.error('idle postgres client failed', err.message))
// The pool only watches idle clients. Without this, a connection lost inside a transaction ends the process.
pool.on('connect', (client) => client.on('error', (err) => console.error('postgres client failed', err.message)))

const OUTAGE_CODES = new Set([
  '57P01', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
])

/** True when Postgres is away, for example while it restarts. False when it answered with an error. */
const isOutage = (err: unknown) =>
  err instanceof Error &&
  (OUTAGE_CODES.has((err as { code?: string }).code ?? '') || /^Connection terminated|not queryable|^Query read timeout/.test(err.message))

/** Also true when every connection stayed busy, which is not retried because more work would make it worse, and when Redis is away. */
export const isUnavailable = (err: unknown) =>
  isOutage(err) || (err instanceof Error && /^timeout exceeded when trying to connect|^Command timed out/.test(err.message))

/** A restart takes a few seconds, so work waits for it instead of failing. */
async function untilBack<T>(work: () => Promise<T>): Promise<T> {
  const giveUpAt = Date.now() + 10_000
  for (;;) {
    try {
      return await work()
    } catch (err) {
      if (!isOutage(err) || Date.now() > giveUpAt) throw err
    }
    await sleep(200)
  }
}

// Every single statement may wait and run again. Writes outside a transaction must therefore be safe to repeat.
const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>
pool.query = ((...args: unknown[]) => untilBack(() => query(...args))) as typeof pool.query

export type Db = Pick<pg.PoolClient, 'query'>

/** Runs `fn` in a transaction. After an outage it runs again from the start, so it may only touch the database. */
export const tx = <T>(fn: (db: Db) => Promise<T>): Promise<T> =>
  untilBack(async () => {
    const client = await pool.connect()
    let broken: Error | undefined
    let committing = false
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      committing = true
      await client.query('COMMIT')
      return result
    } catch (err) {
      // A dead connection cannot roll back. Postgres does it when the connection closes.
      if (isOutage(err)) broken = err as Error
      else await client.query('ROLLBACK').catch((e: Error) => (broken = e))
      // The commit may have worked, so this error must not lead to a second run.
      throw committing ? new Error('The outcome of the commit is unknown', { cause: err }) : err
    } finally {
      client.release(broken)
    }
  })

export async function migrate() {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  await tx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(4242)')
    await db.query(sql)
  })
}
