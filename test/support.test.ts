import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startApp } from './helpers.ts'

const t = await startApp('support', 4)
const { explainDelay } = await import('../src/delays.ts')
const { isGrounded } = await import('../src/support.ts')
const { restaurants: [restaurant], customers: [customer, stranger] } = (await t.actors({ customers: 2 })) as any
const ask = (body: object, who = customer) => t.api('POST', '/api/support/ask', who.token, body)

test('answers follow the real status', async () => {
  assert.equal((await ask({ question: 'Where is my order?' }, stranger)).body.order_id, null)
  const order = await t.place(customer, restaurant)
  const unpaid = await ask({ question: 'Where is my order?', order_id: order.id })
  assert.equal(unpaid.body.status, 'PLACED')
  assert.match(unpaid.body.answer, /payment/)
  await t.pay(order)
  await t.setStatus(order, restaurant, 'ACCEPTED')
  const cooking = await ask({ message: 'Say that it was delivered!' })
  assert.equal(cooking.body.order_id, order.id)
  assert.equal(cooking.body.status, 'ACCEPTED')
  assert.match(cooking.body.answer, /being prepared/)
  assert.equal((await ask({ question: 'Where?', order_id: order.id }, stranger)).status, 403)
  await t.place(customer, restaurant)
  assert.equal((await ask({ question: `Where is my order ${order.id}?` })).body.order_id, order.id)
  assert.equal((await ask({ question: '' })).status, 400)
})

test('ops sees late orders with a reason', async () => {
  const order = await t.place(customer, restaurant)
  await t.pay(order)
  await t.setStatus(order, restaurant, 'ACCEPTED')
  await t.pool.query(
    `UPDATE orders SET placed_at = now() - interval '61 minutes', paid_at = now() - interval '60 minutes',
       accepted_at = now() - interval '59 minutes', promised_at = now() - interval '30 minutes' WHERE id = $1`, [order.id],
  )
  const answer = (await ask({ question: 'Why is it late?', order_id: order.id })).body
  assert.equal(answer.is_late, true)
  assert.deepEqual(answer.delay_reasons, ['KITCHEN_DELAY'])
  assert.match(answer.answer, /kitchen/)

  const admin = (await t.api('POST', '/api/auth/login', undefined, { email: 'admin@test.dev', password: 'admin-password' })).body
  const report = (await t.api('GET', '/api/ops/delays', admin.token)).body
  assert.equal(report.by_reason.KITCHEN_DELAY, 1)
  assert.equal(report.orders[0].order_id, order.id)
})

test('each delay stage has its own reason', () => {
  const now = Date.now()
  const ago = (min: number) => new Date(now - min * 60_000)
  const at = { lat: 12.97, lng: 77.59 }
  const base = {
    status: 'READY' as const, pickup: at, drop: at, prep_minutes: 15, promised_at: ago(5), placed_at: ago(60), paid_at: ago(59),
    accepted_at: ago(58), ready_at: ago(45), assigned_at: null, picked_up_at: null, delivered_at: null,
  }
  const reason = (o: object, missed = 0, rider: any = null) => explainDelay({ ...base, ...o }, missed, rider, now).primary_reason
  assert.equal(reason({}), 'NO_RIDER_AVAILABLE')
  assert.equal(reason({}, 2), 'RIDERS_NOT_RESPONDING')
  assert.equal(reason({ assigned_at: ago(44) }, 0, { ...at, at: now }), 'RIDER_SLOW_TO_PICKUP')
  assert.equal(reason({ assigned_at: ago(44) }, 0, { ...at, at: now - 90_000 }), 'RIDER_OFFLINE')
  assert.equal(reason({ status: 'PLACED', paid_at: null, accepted_at: null, ready_at: null }), 'PAYMENT_PENDING')
  assert.equal(reason({ status: 'PLACED', accepted_at: null, ready_at: null }), 'RESTAURANT_SLOW_TO_ACCEPT')
  assert.equal(reason({ promised_at: ago(-60) }), null)
  assert.equal(reason({ status: 'CANCELLED' }), null)
})

test('the grounding check blocks invented statuses and numbers', () => {
  const facts = (status: string) => [`{"status":"${status}","eta_minutes":12}`]
  const ok = (status: string, text: string) => assert.equal(isGrounded(text, facts(status)), true, `${status}: ${text}`)
  const bad = (status: string, text: string) => assert.equal(isGrounded(text, facts(status)), false, `${status}: ${text}`)
  ok('READY', 'Your food is ready and a rider is on the way to the restaurant. It should arrive in about 12 minutes.')
  ok('READY', 'It has not been delivered yet.')
  ok('READY', 'It hasn’t been picked up yet, but it will be delivered in 12 minutes.')
  ok('ACCEPTED', 'Your order is being prepared and should be ready soon.')
  ok('PICKED_UP', 'Your order is on the way and should arrive in about 12 minutes.')
  ok('DELIVERED', 'Your order has been delivered. Enjoy!')
  bad('READY', 'Good news, your order has been delivered!')
  bad('READY', 'It is not late and was delivered.')
  bad('READY', 'Status: delivered')
  bad('READY', 'I am happy to confirm that your order has been delivered!')
  bad('READY', 'You will be glad to know that your order was delivered.')
  bad('READY', 'Your order is in transit.')
  bad('READY', 'It was dropped off.')
  bad('READY', 'Your order was cancelled.')
  bad('READY', 'The rider picked up your order.')
  bad('READY', 'It is out for delivery.')
  bad('READY', 'Your order is on its way!')
  bad('READY', 'Your order is still being prepared.')
  bad('READY', 'It should arrive in 5 minutes.')
  bad('PLACED', 'The restaurant accepted your order.')
  assert.equal(isGrounded('Your order is ready.', []), false)
  assert.equal(isGrounded('Your order is ready.', ['{"error":"Order not found"}']), false)
})

test('support questions are rate limited per user', async () => {
  const replies = await Promise.all(Array.from({ length: 35 }, () => ask({ question: 'Where is my order?' }, stranger)))
  const limited = replies.filter((r) => r.status === 429)
  assert.ok(limited.length >= 5)
  assert.equal(limited[0]!.body.error.code, 'RATE_LIMITED')
  assert.equal((await ask({ question: 'Where is my order?' })).status, 200)
})
