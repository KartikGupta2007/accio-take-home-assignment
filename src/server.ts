import { buildApp } from './app.ts'
import { ensureAdmin } from './auth.ts'
import { config } from './config.ts'
import { migrate, pool } from './db.ts'
import { closeQueues, startDispatcher } from './dispatch.ts'
import { closeRedis } from './redis.ts'

await migrate()
await ensureAdmin()
const app = await buildApp()
const stopDispatcher = await startDispatcher()
await app.listen({ port: config.PORT, host: '0.0.0.0' })

async function shutdown() {
  setTimeout(() => process.exit(1), 10_000).unref() // for example when Redis is away and cannot say goodbye
  await app.close()
  await stopDispatcher()
  await closeQueues()
  await closeRedis()
  await pool.end()
  process.exit(0)
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
