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
  app.get(
    TRACK_URL,
    {
      onRequest: anyRole,
      schema: {
        tags: ['orders'],
        summary: 'Live tracking (Server-Sent Events)',
        description:
          'Events: `snapshot` on connect, `status` when the status or rider changes, `location` on each rider ping, and `eta` every 10 seconds. ' +
          'Every event carries status, rider and eta_seconds. The stream ends after DELIVERED or CANCELLED. ' +
          'Browsers cannot set headers on EventSource, so `?token=` is accepted here.',
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional() }),
        response: { 200: z.string().describe('text/event-stream'), ...errors },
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

      const res = reply.raw

      const send = (type: string) => {
        if (closed) return
        started = true
        const { id: order_id, status, rider, eta_seconds, eta_at } = presentOrder(order, position)
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, order_id, status, rider, eta_seconds, eta_at })}\n\n`)
        if (status === 'DELIVERED' || status === 'CANCELLED') res.end()
      }

      const onPing = (message: string) => {
        position = JSON.parse(message)
        // A slow client skips positions instead of filling memory; the next one replaces them anyway.
        if (started && !res.writableNeedDrain) send('location')
      }

      const refresh = async (event?: string) => {
        if (closed) return
        const before = order
        const latest = (await findOrder(id)) ?? order
        if (latest.rider_id && latest.rider_id !== trackedRider) {
          stopRider()
          trackedRider = latest.rider_id
          stopRider = await subscribe(`rider:${trackedRider}`, onPing)
          position = await lastPosition(trackedRider)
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
          res.end()
        })
      }

      // Subscribe before the snapshot is read, so no change can fall between them.
      const stopOrder = await subscribe(`order:${id}`, () => enqueue(refresh))
      reply.hijack()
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
