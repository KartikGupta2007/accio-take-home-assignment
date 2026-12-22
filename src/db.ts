import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { config } from './config.ts'

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number)
pg.types.setTypeParser(pg.types.builtins.INT8, Number)

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 20, connectionTimeoutMillis: 5_000 })
pool.on('error', (err) => console.error('idle postgres client failed', err.message))
// The pool only watches idle clients. Without this, a connection lost inside a transaction ends the process.
pool.on('connect', (client) => client.on('error', (err) => console.error('postgres client failed', err.message)))

export type Db = Pick<pg.PoolClient, 'query'>

export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => (broken = e))
    throw err
  } finally {
    client.release(broken)
  }
}

export async function migrate() {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  await tx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(4242)')
    await db.query(sql)
  })
}
