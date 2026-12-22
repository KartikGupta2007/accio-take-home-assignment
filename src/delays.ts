import { z } from 'zod'
import type { App } from './app.ts'
import { requireRole } from './auth.ts'
import { pool } from './db.ts'
import { errors } from './errors.ts'
import { type EtaInput, etaSeconds } from './geo.ts'
import { isOnline, lastPositions, type RiderPosition } from './locations.ts'
import { type Order, SELECT_ORDER } from './orders.ts'

export const REASONS = {
  PAYMENT_PENDING: 'Payment was not completed promptly',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant took long to accept the order',
  KITCHEN_DELAY: 'The kitchen is taking longer than its usual preparation time',
  NO_RIDER_AVAILABLE: 'No rider with free capacity was available nearby',
  RIDERS_NOT_RESPONDING: 'Riders nearby did not take the delivery or stopped responding',
  RIDER_SLOW_TO_PICKUP: 'The rider took long to reach the restaurant',
  TRANSIT_DELAY: 'The trip to the customer is taking longer than expected',
  RIDER_OFFLINE: 'The rider has stopped sending their location',
  UNCLASSIFIED: 'No single stage explains the delay',
} as const
export type Reason = keyof typeof REASONS

type Input = Pick<
  Order,
  | 'status' | 'pickup' | 'drop' | 'prep_minutes' | 'promised_at' | 'placed_at' | 'paid_at' | 'accepted_at'
  | 'ready_at' | 'assigned_at' | 'picked_up_at' | 'delivered_at'
> &
  Pick<EtaInput, 'other_orders'>

const MINUTE = 60_000

/** Compares the time spent in each stage with its budget. Late means late now, or predicted to be late. */
export function explainDelay(o: Input, missedOffers: number, rider: RiderPosition | null, now = Date.now()) {
  const eta = etaSeconds({ ...o, rider: o.status === 'DELIVERED' ? null : rider }, now)
  const arrival = o.delivered_at?.getTime() ?? now + (eta ?? 0) * 1000
  const minutesLate = eta === null ? 0 : Math.max(0, Math.round((arrival - o.promised_at.getTime()) / MINUTE))
  if (minutesLate === 0) return { is_late: false, minutes_late: 0, primary_reason: null, reasons: [] }

  const trip = (etaSeconds({ ...o, status: 'PICKED_UP', rider: o.pickup, other_orders: null }) ?? 0) / 60
  const stages: [Reason, start: Date | null, end: Date | null, budgetMinutes: number][] = [
    ['PAYMENT_PENDING', o.placed_at, o.paid_at, 3],
    ['RESTAURANT_SLOW_TO_ACCEPT', o.paid_at, o.accepted_at, 3],
    ['KITCHEN_DELAY', o.accepted_at, o.ready_at, o.prep_minutes],
    [missedOffers > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', o.ready_at, o.assigned_at, 2],
    ['RIDER_SLOW_TO_PICKUP', o.assigned_at, o.picked_up_at, 10],
    ['TRANSIT_DELAY', o.picked_up_at, o.delivered_at, trip + 3],
  ]
  const reasons = stages
    .flatMap(([code, start, end, budget]) => {
      const over = start ? Math.round(((end?.getTime() ?? now) - start.getTime()) / MINUTE - budget) : 0
      return over >= 1 ? [{ code, minutes_over: over, detail: REASONS[code] }] : []
    })
    .sort((a, b) => b.minutes_over - a.minutes_over)
  if (o.assigned_at && !o.delivered_at && !isOnline(rider))
    reasons.unshift({ code: 'RIDER_OFFLINE', minutes_over: 0, detail: REASONS.RIDER_OFFLINE })
  if (reasons.length === 0) reasons.push({ code: 'UNCLASSIFIED', minutes_over: 0, detail: REASONS.UNCLASSIFIED })
  return { is_late: true, minutes_late: minutesLate, primary_reason: reasons[0]!.code, reasons }
}

const MISSED_OFFERS = `(SELECT count(*) FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED', 'DECLINED', 'ABANDONED'))`

export async function delayOf(order: Order, rider: RiderPosition | null) {
  const { rows } = await pool.query(`SELECT ${MISSED_OFFERS} AS missed FROM orders o WHERE o.id = $1`, [order.id])
  return explainDelay(order, rows[0].missed, rider)
}

const reasonCode = z.enum(Object.keys(REASONS) as [Reason, ...Reason[]])

export function delayRoutes(app: App) {
  app.get(
    '/api/ops/delays',
    {
      onRequest: requireRole('admin'),
      schema: {
        tags: ['ops'],
        summary: 'Late orders with classified reasons',
        description:
          'Covers orders of the last 24 hours that are active or were delivered late, up to the 1000 newest. ' +
          'An active order counts as late as soon as its ETA passes the promised time.',
        response: {
          200: z.object({
            checked: z.number(),
            late: z.number(),
            by_reason: z.record(z.string(), z.number()),
            orders: z.array(
              z.object({
                order_id: z.string(),
                status: z.string(),
                minutes_late: z.number(),
                primary_reason: reasonCode.nullable(),
                reasons: z.array(z.object({ code: reasonCode, minutes_over: z.number(), detail: z.string() })),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async () => {
      const { rows } = await pool.query<Order & { missed: number }>(
        `${SELECT_ORDER.replace('SELECT o.*', `SELECT o.*, ${MISSED_OFFERS} AS missed`)}
         WHERE o.placed_at > now() - interval '24 hours' AND o.status <> 'CANCELLED'
           AND (o.delivered_at IS NULL OR o.delivered_at > o.promised_at) ORDER BY o.placed_at DESC LIMIT 1000`,
      )
      const positions = await lastPositions([...new Set(rows.flatMap((o) => o.rider_id ?? []))])
      const orders = rows
        .map((o) => ({
          order_id: o.id,
          status: o.status,
          ...explainDelay(o, o.missed, (o.rider_id && positions.get(o.rider_id)) || null),
        }))
        .filter((o) => o.is_late)
        .sort((a, b) => b.minutes_late - a.minutes_late)
      const byReason: Record<string, number> = {}
      for (const { primary_reason: r } of orders) if (r) byReason[r] = (byReason[r] ?? 0) + 1
      return { checked: rows.length, late: orders.length, by_reason: byReason, orders }
    },
  )
}
