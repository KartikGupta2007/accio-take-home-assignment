import { z } from 'zod'

export const latLng = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) })
export type LatLng = z.infer<typeof latLng>

const rad = Math.PI / 180

export function distanceM(a: LatLng, b: LatLng) {
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h))
}

/** A point `meters` away from `from` in the direction `bearing` (radians). */
export function offset(from: LatLng, meters: number, bearing: number): LatLng {
  const degrees = meters / 111_320
  return {
    lat: from.lat + degrees * Math.cos(bearing),
    lng: ((from.lng + (degrees * Math.sin(bearing)) / Math.cos(from.lat * rad) + 540) % 360) - 180,
  }
}

const ROAD_FACTOR = 1.3
const SPEED_MPS = 25 / 3.6
const HANDOVER_S = 120
const FIND_RIDER_S = 300
// 0 means delivered, so a rider at the door still shows a minute.
const AT_THE_DOOR_S = 60

const travelS = (a: LatLng, b: LatLng) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS

export type EtaInput = {
  status: string
  pickup: LatLng
  drop: LatLng
  prep_minutes: number
  accepted_at: Date | null
  rider: LatLng | null
}

/**
 * Seconds until delivery, or null when the order is cancelled.
 * shortcut: a batched order ignores the other drop on the route; add stop sequencing when batches exceed 2 orders.
 */
export function etaSeconds(o: EtaInput, now = Date.now()): number | null {
  if (o.status === 'CANCELLED') return null
  if (o.status === 'DELIVERED') return 0
  if (o.status === 'PICKED_UP') return Math.max(AT_THE_DOOR_S, Math.round(travelS(o.rider ?? o.pickup, o.drop)))

  const reachRestaurant = o.rider ? travelS(o.rider, o.pickup) : FIND_RIDER_S
  let prep = 0
  if (o.status === 'PLACED') prep = o.prep_minutes * 60
  if (o.status === 'ACCEPTED') prep = Math.max(0, o.prep_minutes * 60 - (now - (o.accepted_at?.getTime() ?? now)) / 1000)
  return Math.round(prep + reachRestaurant + HANDOVER_S + travelS(o.pickup, o.drop))
}
