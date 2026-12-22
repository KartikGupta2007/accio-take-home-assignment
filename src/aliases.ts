import type { FastifyRequest } from 'fastify'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Copies the first alias that is present into the documented field, before validation runs. */
export function renameKeys(value: unknown, names: Record<string, string[]>) {
  if (!isObject(value)) return
  for (const [field, aliases] of Object.entries(names)) {
    const alias = aliases.find((a) => value[a] !== undefined)
    if (value[field] === undefined && alias) value[field] = value[alias]
  }
}

// The brief fixes the routes but not these bodies, so common spellings are accepted too.
export async function orderAliases(req: FastifyRequest) {
  renameKeys(req.body, {
    restaurant_id: ['restaurantId'],
    drop: ['dropoff', 'drop_location', 'dropLocation', 'delivery_location', 'deliveryLocation', 'destination', 'location'],
  })
  const items = isObject(req.body) && req.body.items
  if (Array.isArray(items))
    for (const item of items) renameKeys(item, { qty: ['quantity'], price: ['unit_price', 'unitPrice'], name: ['title'] })
}

export async function supportAliases(req: FastifyRequest) {
  renameKeys(req.body, { question: ['message', 'query', 'text'], order_id: ['orderId'] })
}
