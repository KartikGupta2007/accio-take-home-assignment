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
  await app.close()
  await stopDispatcher()
  await closeQueues()
  await closeRedis()
  await pool.end()
  process.exit(0)
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
