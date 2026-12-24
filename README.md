# Tomato dispatch

Backend that assigns the nearest free rider to a food order within seconds and streams the rider to the customer with a live ETA.

- **Live:** https://api-production-3aa7b317.up.railway.app
- **API docs:** https://api-production-3aa7b317.up.railway.app/docs (OpenAPI JSON at `/docs/json`)
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md) explains the design with diagrams
- **Stack:** Node 24 and TypeScript (run directly, no build step), Fastify, Postgres, Redis, BullMQ

## Run it

Needs Node 24+, Postgres and Redis.

```bash
createdb tomato
cp .env.example .env        # set JWT_SECRET, for example with: openssl rand -hex 32
npm install
npm run dev                 # creates the tables, then listens on :3000
npm test                    # creates its own databases; uses Redis databases 1 to 10
npm run simulate -- --riders 100 --orders 300 --seconds 60
```

`npm test` empties Redis databases 1 to 10 on `TEST_REDIS_URL` (default `redis://localhost:6379`). To keep your own data safe, give it a separate Redis:

```bash
redis-server --port 6399 --save "" --daemonize yes
TEST_REDIS_URL=redis://localhost:6399 npm test
redis-cli -p 6399 shutdown nosave
```

## Try it

This takes one order from creation to delivery. It needs `jq` and a server with `EVAL_HOOKS=true`, such as the live one.

```bash
URL=http://localhost:3000   # or https://api-production-3aa7b317.up.railway.app
api() { curl -s "$URL$1" -H "Authorization: Bearer $2" -H 'Content-Type: application/json' "${@:3}"; }

# One rider, one restaurant and one customer, in a place where no other rider competes
ACTORS=$(api /api/eval/actors "" -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":10,"lng":70}}')
CUSTOMER=$(jq -r '.customers[0].token' <<<"$ACTORS")
SHOP=$(jq -r '.restaurants[0].token' <<<"$ACTORS");  SHOP_ID=$(jq -r '.restaurants[0].id' <<<"$ACTORS")
RIDER=$(jq -r '.riders[0].token' <<<"$ACTORS");      RIDER_ID=$(jq -r '.riders[0].id' <<<"$ACTORS")

ORDER=$(api /api/orders "$CUSTOMER" -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"restaurant_id\":\"$SHOP_ID\",\"items\":[{\"name\":\"Soup\",\"qty\":2,\"price\":150}]}" | jq -r .id)
api /api/payments/mock "$CUSTOMER" -d "{\"order_id\":\"$ORDER\"}" | jq -c .
api "/api/orders/$ORDER/status" "$SHOP" -d '{"status":"ACCEPTED"}' | jq -c '{status, eta_seconds}'
api "/api/orders/$ORDER/status" "$SHOP" -d '{"status":"READY"}' | jq -c '{status, eta_seconds}'

sleep 1   # the dispatcher makes the offer
OFFER=$(api "/api/riders/$RIDER_ID/offers" "$RIDER" | jq -r '.offers[0].offer_id')
api "/api/riders/$RIDER_ID/offers/$OFFER/accept" "$RIDER" -X POST | jq -c .
api "/api/orders/$ORDER/status" "$RIDER" -d '{"status":"PICKED_UP"}' | jq -c '{status, eta_seconds}'
api "/api/orders/$ORDER/status" "$RIDER" -d '{"status":"DELIVERED"}' | jq -c '{status, eta_seconds}'
```

To watch it live, run this in a second terminal after the order is created: `curl -N -H "Authorization: Bearer $CUSTOMER" "$URL/api/orders/$ORDER/track"`, with the same three values.

## API

Send the JWT as `Authorization: Bearer <token>`. Every error has the shape `{"error": {"code", "message", "details?"}}`. The full schemas are in the [API docs](https://api-production-3aa7b317.up.railway.app/docs).

| Route | Who | What |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | anyone | Get an account and a JWT |
| `POST /api/orders` | customer | Create an order, needs an `Idempotency-Key` header |
| `GET /api/orders`, `GET /api/orders/:id` | owner, admin | Orders with live ETA |
| `POST /api/orders/:id/status` | depends on the move | Move an order to its next [status](#order-states) |
| `GET /api/orders/:id/track` | owner, admin | [Live tracking](#live-tracking) stream |
| `POST /api/riders/:id/location` | that rider | Location ping |
| `GET /api/riders/:id`, `GET /api/riders/:id/offers` | that rider, admin | Rider state, live offers |
| `POST /api/riders/:id/offers/:offerId/accept`, `.../decline` | that rider | Answer an offer |
| `POST /api/payments/webhook` | payment provider | [Signed payment event](#payments) |
| `POST /api/support/ask` | anyone logged in | [Ask about an order](#ai-support) |
| `GET /api/ops/delays` | admin | Late orders with reasons |
| `GET /healthz` | anyone | Checks Postgres and Redis |
| `POST /api/eval/actors`, `POST /api/payments/mock` | anyone, customer | [Test hooks](#test-hooks) |

## Configuration

The app checks these on start and stops if a required one is missing.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | required | Connections |
| `JWT_SECRET` | required | At least 32 characters |
| `WEBHOOK_SECRET` | required | Shared with the payment provider |
| `PORT` | `3000` | |
| `EVAL_HOOKS` | `false` | Turns on the [test hooks](#test-hooks) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | none | Creates or updates an admin on start |
| `GROQ_API_KEYS`, `GROQ_MODELS` | none, two GPT-OSS models | Comma-separated. Without a key, rules answer support questions |
| `OFFER_TTL_MS` | `30000` | How long a rider can accept |
| `RIDER_OFFLINE_MS`, `RIDER_GRACE_MS` | `60000` each | Silence until offline, then until uncollected orders move on |
| `DISPATCH_RADIUS_M` | `5000` | Search radius without surge |
| `RATE_LIMIT_PER_MIN` | `12000` | Requests per user |
| `LOG_LEVEL` | `info` | |

## How it works

Postgres decides, Redis only suggests. [ARCHITECTURE.md](ARCHITECTURE.md) has the data model, the flows and the trade-offs.

```
 customer ──POST /orders──▶ ┌──────────┐  orders, offers, payments   ┌──────────┐
 provider ──webhook───────▶ │   API    │ ──────────────────────────▶ │ Postgres │ source of truth
 restaurant ──READY───────▶ │          │                             └────▲─────┘
                            └──┬───▲───┘                                  │ row locks
 rider ──ping / 5 s────────────┤   │ SSE                                  │
                            ┌──▼───┴───┐   job per READY order   ┌────────┴────────┐
                            │  Redis   │ ──────────────────────▶ │ dispatch worker │
                            │ GEO, pub/│ ◀── nearest riders ──── │ + 1 s sweep     │
                            │ sub,queue│                         └─────────────────┘
                            └──────────┘
```

| Module | Job |
|---|---|
| `src/orders.ts` | State machine, idempotent creation, order JSON |
| `src/dispatch.ts` | Queue, worker, sweep, offers, accept, decline, orders of lost riders |
| `src/locations.ts` | Pings, nearest-rider query, offline detection |
| `src/tracking.ts` | SSE stream |
| `src/geo.ts` | Distance and ETA |
| `src/payments.ts`, `src/signature.ts` | Webhook and mock provider |
| `src/support.ts`, `src/delays.ts` | AI support and delay reasons |

### Order states

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | restaurant, only after payment |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | the assigned rider |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED, ACCEPTED | CANCELLED | customer or restaurant |
| READY | CANCELLED | restaurant |
| PICKED_UP | CANCELLED | only an admin, for example when the rider disappeared with the food |

Everything else returns `409 ILLEGAL_TRANSITION`. A legal move by a role that can never make it, such as a customer who sets ACCEPTED, returns 403. Admins may make any legal move. Cancelling a paid order sets `payment_status` to `REFUND_DUE`.

## Design questions

### How is double assignment prevented?

Postgres decides. Redis and the queue only suggest, so a duplicate job or a stale position cannot cause a wrong assignment.

1. **One live offer per order.** A partial unique index allows one `PENDING` offer per order, and another allows one `ACCEPTED` offer. Two workers that dispatch the same order cannot both succeed.
2. **One transaction per accept.** It locks the order, the offer and the rider, in that order. Then it checks that the order is still READY and free, that the offer is live, and that the rider has room. Every path locks in the same order, so they cannot deadlock.
3. **Capacity is counted, not stored.** Load is counted from the orders table while the rider row is locked. There is no counter that could drift. A live offer reserves a slot, so a rider is never offered more than they can carry.

`test/race.test.ts` runs parallel workers, duplicate accepts and riders who try to take each other's offers.

### What happens when a rider accepts after the timeout?

They get `409 OFFER_EXPIRED` and nothing changes. The check uses `clock_timestamp()` after the locks are held, so it does not depend on the sweep having run, and time spent waiting for a lock counts too. A sweep runs every second, marks the offer `EXPIRED` and queues the order again. Riders who already missed this order go to the back of the line.

An offer can be answered only once, so exactly one accept per order ever returns 200. A rider app that lost the response and retries gets `409 OFFER_CLOSED` with `details.status: "ACCEPTED"`, which tells it that the first call worked.

### How do location writes scale?

A ping never touches Postgres. It is one Redis round trip that overwrites the last position (`GEOADD`), the last-seen time (`ZADD`) and the last known position (`HSET`), then publishes it. Memory depends on the number of riders, not the number of pings. 10,000 riders that ping every 5 seconds make 2,000 pings per second.

The next step would be one GEO key per city, which spreads the load over a Redis cluster. API instances are stateless, so more can be added behind a load balancer.

Riders silent for 60 seconds are skipped by every nearest-rider query and removed by the sweep.

### Which order goes first when riders are scarce?

The one that waited longest. An order that finds no rider tries again every 2 seconds. When a rider delivers, declines or loses an order to a cancellation, the app queues the oldest waiting orders near that rider at once, so newer orders do not overtake them. One rare case is left, see [Not built](#not-built).

### What if a rider disappears after accepting?

A rider who is offline (60 seconds without a ping) and stays offline for another 60 seconds loses every order they have not collected yet. The order goes back to the queue, the old offer becomes `ABANDONED`, and the customer's stream shows the change. The second minute keeps a short loss of signal from costing a rider the order. It is counted from when the app first saw the rider offline, so a Redis that lost all pings does not free every order at once.

### What if something crashes?

An order that is READY without a rider is visible in Postgres. The sweep queues it again, so a lost job, a killed worker or a Redis that lost all its data only delays dispatch. The sweep is a loop inside the app, because a schedule stored in Redis would be lost with it. Riders reappear with their next ping. 

When Postgres restarts, requests wait for it for up to 10 seconds instead of failing, and an interrupted transaction runs again from the start. Only a commit whose answer was lost is not repeated, because it may have worked. After 10 seconds the answer is `503 UNAVAILABLE`. A request that finds every connection busy for 5 seconds gets the same answer.

While Redis is away, orders and payments still work: rate limits are skipped and the rider's position is `null`. Pings and new offers wait for it in the same way: 10 seconds, then `503`. Streams stay open through both outages, and read their order again as soon as Redis is back, so no status change is lost.

On `SIGTERM` the app takes no new connections, lets running requests finish, ends the streams (clients connect again by themselves) and exits within 10 seconds.

`test/resilience.test.ts` wipes Redis during a dispatch and cuts every Postgres connection under traffic. `test/postgres-outage.test.ts` and `test/redis-outage.test.ts` put a proxy in front of each and take it away: refused connections, dead connections, a host name that does not resolve, and a shutdown in the middle.

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the JWT in the `Authorization` header. Browsers cannot set headers on `EventSource`, so `?token=` works on this route too.

```bash
curl -N -H "Authorization: Bearer $TOKEN" $URL/api/orders/$ORDER/track
```

| `type` | When |
|---|---|
| `snapshot` | On connect |
| `status` | The status or the rider changed |
| `location` | The rider sent a ping |
| `eta` | Every 10 seconds |

Every event has the same data: `{type, order_id, status, rider: {id, location, online, last_seen_at}, eta_seconds, eta_at}`. Events have no `event:` name, so `EventSource.onmessage` receives all of them. The stream ends after DELIVERED or CANCELLED. An `EventSource` then reconnects by itself and gets 204, which stops it.

The ETA adds the remaining preparation time, the rider's trip to the restaurant, 2 minutes of handover and the trip to the customer. A rider with several orders is assumed to drive to the nearest next stop, and each stop on the way counts. It assumes 25 km/h and roads 1.3 times longer than a straight line. A rider at the door still shows 10 seconds, because 0 means delivered.

## Payments

- The signature covers the raw bytes and is compared in constant time. The body is read as JSON whatever its content type says. Forged, changed or missing signatures get 401.
- Signatures more than 5 minutes old get 401.
- A repeated event id gets 200 with `duplicate: true` and changes nothing. The event row and the payment commit together.
- An amount that differs from the order total gets 422.

`POST /api/payments/mock` lets a customer pay through this same webhook during a demo.

## AI support

`POST /api/support/ask` with `{question, order_id?}`. Without `order_id`, it uses the order id written in the question, or else the caller's newest active order. The model can only call three tools that read the caller's own orders. Its answer is then checked in code: a claimed status, delay or rider must match a tool result for this order, and every number must appear in one. Causes that no tool knows, such as traffic, are rejected. If the check fails, or no model is reachable, a rule-based answer built from the same data is sent. The same happens when the model takes longer than 4 seconds or the order changes status while it writes. `status` and `eta_minutes` in the response always come from the database.

`GROQ_API_KEYS` takes several keys and `GROQ_MODELS` several models. Groq limits each key and model separately, so every pair is a fallback: the first model on every key, then the next model, then the rules. A pair that is out of quota is skipped until Groq says it may be asked again. The check understands English, so answers are in English.

`GET /api/ops/delays` (admin) lists late orders with a classified reason, such as `KITCHEN_DELAY` or `NO_RIDER_AVAILABLE`. It compares the time spent in each stage with a budget. No model is involved.

## Bonus features

- **Batching:** a rider who is on the way to the same restaurant, with a drop within 1.5 km, is preferred over an idle rider up to 1 km closer. To see it, give two orders from one restaurant nearby `drop` points: the second offer has `batched: true`. Orders without a `drop` are never batched.
- **Surge:** with 5 or more waiting orders and too few free riders, the search radius grows up to twice its size. To see it, make 6 orders READY while no rider is near, then let one rider ping there: the offers have `surge` above 1.
- **Rate limits per user:** 30 support questions and 600 new orders per minute, and 12,000 requests in total. Register and login allow 60 per minute per IP address. To see it, ask support 31 questions: the last gets 429.

## Test hooks

`EVAL_HOOKS=true` enables `POST /api/eval/actors` and `POST /api/payments/mock`. Restaurants are created exactly at `near`. Riders start online 1 to 2 km away and go offline after 60 seconds without a ping.

**Keep it off in a real deployment.** These routes give tokens to anyone and mark orders as paid without money.

## Choices where the brief is open

- Payment marks the order as paid. The restaurant still accepts it, because a kitchen can be full.
- The brief has no menu, so prices come with the order (default 100). A real system must read them from a menu.
- `drop` is optional and defaults to the restaurant's location. Common spellings such as `quantity`, `restaurantId` and `delivery_location` are accepted.

## Not built

- Food that was already collected is not reassigned if its rider disappears, because the food is with them. Ops sees the late order as `RIDER_OFFLINE`, and an admin can cancel it.
- `REFUND_DUE` is only a marker. No refund is sent.
- Orders that are never paid or never accepted are not cancelled automatically.
- Riders ask for offers with `GET /api/riders/:id/offers`. There is no push notification.
- If a rider becomes free just as the oldest order's last try is ending, a newer order can get the slot first. The older one tries again within about 2 seconds.
- Tokens last one day and cannot be revoked.
- Trips use straight-line distance, without traffic.
