import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { App } from './app.ts'
import { anyRole } from './auth.ts'
import { errors } from './errors.ts'
import { lastPosition, type RiderPosition } from './locations.ts'
import { findOrder, orderFor, presentOrder, type Status, STATUSES } from './orders.ts'
import { subscribe } from './redis.ts'

export const TRACK_URL = '/api/orders/:id/track'
const REFRESH_MS = 10_000

export function trackingRoutes(app: App) {
  // A stream has no end of its own, so a shutdown would wait for it. Clients connect again to the next instance.
  const streams = new Set<ServerResponse>()
  app.addHook('preClose', async () => streams.forEach((res) => res.end()))

  app.get(
    TRACK_URL,
    {
      onRequest: anyRole,
      exposeHeadRoute: false, // a HEAD request would wait for the end of the stream
      schema: {
        tags: ['orders'],
        summary: 'Live tracking (Server-Sent Events)',
        description:
          'Every event is a JSON `data:` line with type, order_id, status, rider, eta_seconds and eta_at. The type is `snapshot` on connect, ' +
          '`status` when the status or rider changes, `location` on each rider ping, and `eta` every 10 seconds. ' +
          'The stream ends after DELIVERED or CANCELLED. ' +
          'Browsers cannot set headers on EventSource, so `?token=` is accepted here.',
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional() }),
        response: {
          200: { description: 'The stream', content: { 'text/event-stream': { schema: z.string() } } },
          204: z.null().describe('Already finished'),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params
      let order = await orderFor(req.user, id)
      let position: RiderPosition | null = null
      let trackedRider: string | null = null
      let stopRider = () => {}
      let started = false
      let closed = false

      // EventSource reconnects by itself after the end of a stream. 204 is how the standard says stop.
      const finished = order.status === 'DELIVERED' || order.status === 'CANCELLED'
      if (finished && req.headers['last-event-id'] === order.status) return reply.code(204).send(null)
      const res = reply.raw

      const send = (type: string) => {
        if (closed || res.writableEnded) return
        // A slow client skips positions instead of filling memory; the next one replaces them anyway.
        if (type !== 'status' && res.writableNeedDrain) return
        started = true
        const { id: order_id, status, rider, eta_seconds, eta_at } = presentOrder(order, position)
        // No `event:` line: EventSource.onmessage only receives unnamed events. The id tells a reconnect what was seen.
        res.write(`id: ${status}\ndata: ${JSON.stringify({ type, order_id, status, rider, eta_seconds, eta_at })}\n\n`)
        if (status === 'DELIVERED' || status === 'CANCELLED') {
          res.end()
          // A client that never reads the rest would keep the stream open for good.
          setTimeout(() => res.destroy(), REFRESH_MS).unref()
        }
      }

      const onPing = (message: string) => {
        position = JSON.parse(message)
        // Right after an accept, the pings can be faster than the order that names this rider.
        if (started && order.rider_id === trackedRider) send('location')
      }

      const refresh = async (event?: string) => {
        // Nothing may be written before the headers. The snapshot reads the latest state anyway.
        if (closed || (!started && event !== 'snapshot')) return
        const before = order
        const latest = (await findOrder(id)) ?? order
        if (latest.rider_id !== trackedRider) {
          stopRider()
          stopRider = () => {}
          position = null
          trackedRider = latest.rider_id
          if (trackedRider) {
            stopRider = await subscribe(`rider:${trackedRider}`, onPing).catch((err) => {
              trackedRider = null // the next refresh tries again
              throw err
            })
            const last = await lastPosition(trackedRider)
            position ??= last // a ping that came in meanwhile is newer
          }
        }
        // Two quick changes can both be in the database already. The timestamps show which steps were passed.
        if (started)
          for (const status of STATUSES.slice(STATUSES.indexOf(before.status) + 1, STATUSES.indexOf(latest.status)))
            if (latest[`${status.toLowerCase() as Lowercase<Status>}_at`]) {
              order = { ...latest, status }
              send('status')
            }
        order = latest
        send(event ?? (order.status !== before.status || order.rider_id !== before.rider_id ? 'status' : 'eta'))
      }

      // Refreshes run one after another, so events cannot arrive out of order.
      let work = Promise.resolve()
      const enqueue = (task: () => Promise<void>) => {
        work = work.then(task).catch((err) => {
          req.log.error(err, 'tracking failed')
          // An open stream stays open, because the next refresh can work again.
          if (!started) res.end()
        })
      }

      // Subscribe before the snapshot is read, so no change can fall between them.
      const stopOrder = await subscribe(`order:${id}`, () => enqueue(refresh))
      reply.hijack()
      streams.add(res)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const timer = setInterval(() => enqueue(refresh), REFRESH_MS)
      enqueue(() => refresh('snapshot'))
      const cleanUp = () => {
        if (closed) return
        closed = true
        streams.delete(res)
        clearInterval(timer)
        enqueue(async () => {
          stopOrder()
          stopRider()
        })
      }
      res.on('close', cleanUp)
      if (res.destroyed) cleanUp()
    },
  )
}
