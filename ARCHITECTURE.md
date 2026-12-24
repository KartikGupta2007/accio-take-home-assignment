# Architecture

How Tomato dispatch is built, and why. To run it or call the API, see the [README](README.md).

**The rule behind every decision: Postgres decides, Redis only suggests.** Assignments, payments and statuses are decided in Postgres transactions. Redis holds what changes fast and may be lost: rider positions, the job queue and messages between instances. A Redis that loses everything delays dispatch, but cannot make it wrong.

## Contents

- [Overview](#overview)
- [Code map](#code-map)
- [Data model](#data-model)
- [Order lifecycle](#order-lifecycle)
- [Dispatch](#dispatch)
- [Concurrency](#concurrency)
- [Locations and live tracking](#locations-and-live-tracking)
- [Payments](#payments)
- [AI support](#ai-support)
- [Failure handling](#failure-handling)
- [Security](#security)
- [Testing](#testing)
- [Decisions and trade-offs](#decisions-and-trade-offs)
- [Scaling](#scaling)
- [Known limits](#known-limits)

## Overview

```mermaid
flowchart LR
  C[Customer]
  R[Restaurant]
  D[Rider app]
  P[Payment provider]

  subgraph Node["One Node.js process, can run several times"]
    API[Fastify API]
    W[Dispatch worker]
    S[Sweep, every 1 s]
  end

  PG[(Postgres<br/>source of truth)]
  RD[(Redis<br/>positions, queue, pub/sub)]
  G[Groq LLM]

  C -- "orders, support" --> API
  API -- "live tracking (SSE)" --> C
  R -- "ACCEPTED, READY" --> API
  D -- "ping every 5 s, accept" --> API
  P -- "signed webhook" --> API

  API -- "orders, offers, payments" --> PG
  API -- "pings, jobs, publish" --> RD
  RD -- "job per READY order" --> W
  RD -- "nearest riders" --> W
  W -- "create offer" --> PG
  S -- "expire, repair" --> PG
  S -- "queue again" --> RD
  API -. "questions" .-> G
```

One process runs three things:

| Part | Job |
|---|---|
| **API** | HTTP routes, the webhook and the tracking streams |
| **Dispatch worker** | Takes one job per READY order and offers the order to the best rider |
| **Sweep** | Every second: expires offers, frees the orders of lost riders and queues orders that were missed |

Instances share their state through Postgres and Redis, so more of them can run behind a load balancer. Only two timers live in memory: how long a rider has been offline, and which Groq key is out of quota. A restart only starts them again.

## Code map

| File | Responsibility |
|---|---|
| [`src/server.ts`](src/server.ts) | Starts everything in order, and stops it cleanly on `SIGTERM` |
| [`src/app.ts`](src/app.ts) | Fastify setup: JWT, rate limits, OpenAPI docs, one error format |
| [`src/schema.sql`](src/schema.sql) | Tables, checks and indexes, applied on every start |
| [`src/orders.ts`](src/orders.ts) | State machine, idempotent creation, order JSON |
| [`src/dispatch.ts`](src/dispatch.ts) | Queue, worker, rider ranking, offers, accept, decline, sweep |
| [`src/locations.ts`](src/locations.ts) | Pings, nearest riders, offline detection |
| [`src/tracking.ts`](src/tracking.ts) | Server-Sent Events stream |
| [`src/geo.ts`](src/geo.ts) | Distance and ETA |
| [`src/payments.ts`](src/payments.ts), [`src/signature.ts`](src/signature.ts) | Webhook, mock provider, HMAC signature |
| [`src/support.ts`](src/support.ts), [`src/delays.ts`](src/delays.ts) | AI support, and reasons for late orders |
| [`src/auth.ts`](src/auth.ts) | Register, login, role checks |
| [`src/db.ts`](src/db.ts), [`src/redis.ts`](src/redis.ts) | Connections, transactions, waiting through outages |
| [`src/config.ts`](src/config.ts), [`src/errors.ts`](src/errors.ts), [`src/aliases.ts`](src/aliases.ts) | Checked settings, error type, accepted field spellings |
| [`src/eval.ts`](src/eval.ts) | Test accounts, only with `EVAL_HOOKS=true` |

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : "places"
  restaurants ||--o{ orders : "cooks"
  riders |o--o{ orders : "delivers"
  orders ||--o{ offers : "is offered through"
  riders ||--o{ offers : "receives"
  orders ||--o{ payment_events : "is paid by"

  users {
    uuid id PK
    text role
    text email UK
  }
  riders {
    uuid id PK
    int capacity
  }
  orders {
    uuid id PK
    uuid rider_id FK "null until accepted"
    text status
    text payment_status
    text idempotency_key "unique per customer"
    timestamptz promised_at
    timestamptz next_dispatch_at
  }
  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at
  }
  payment_events {
    text id PK "id from the provider"
  }
```

The indexes carry part of the logic:

| Constraint | Guarantees |
|---|---|
| `offers_one_pending`: unique `order_id` where `status = 'PENDING'` | One live offer per order |
| `offers_one_accepted`: unique `order_id` where `status = 'ACCEPTED'` | One winner per order |
| `UNIQUE (customer_id, idempotency_key)` | A repeated request creates one order |
| `payment_events.id` primary key | A payment event counts once |

"Assigned" is not a status. An order is assigned when it is READY and has a `rider_id`. Each stage stores its own timestamp, which the tracking stream and the delay report use.

**Redis keys**

| Key | Type | Content |
|---|---|---|
| `riders:geo` | GEO | Positions of online riders |
| `riders:seen` | sorted set | Last ping time of online riders |
| `riders:last` | hash | Last known position of every rider |
| `order:<id>`, `rider:<id>` | pub/sub channels | "This order changed", "this rider moved" |
| BullMQ keys, `rate:*` | | Dispatch queue and rate limits |

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED : restaurant, only if paid
  ACCEPTED --> READY : restaurant
  READY --> PICKED_UP : assigned rider
  PICKED_UP --> DELIVERED : assigned rider
  PLACED --> CANCELLED : customer or restaurant
  ACCEPTED --> CANCELLED : customer or restaurant
  READY --> CANCELLED : restaurant
  PICKED_UP --> CANCELLED : admin only
  DELIVERED --> [*]
  CANCELLED --> [*]
```

The rules are one table in the code, `TRANSITIONS` in `src/orders.ts`. `changeStatus` locks the order row, checks the move against the table, and saves the status with its timestamp. Only after the commit does it announce the change and queue the dispatch job, because a transaction may run twice after an outage and must contain nothing but database work.

**Creating an order** inserts with `ON CONFLICT DO NOTHING` and then reads the row back. The unique index picks the winner when two identical requests arrive together, so there is no gap between a check and an insert. A stored hash of the body detects a key that is reused for a different order.

## Dispatch

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant Q as Redis
  participant W as Worker
  participant P as Postgres
  participant D as Rider

  R->>A: status READY
  A->>P: save READY
  A->>Q: add job, job id = order id
  Q->>W: job
  W->>Q: nearest online riders
  W->>P: who has room, who already missed this order
  W->>P: create offer for the best rider, 30 s
  D->>A: GET offers
  A-->>D: the live offer
  alt accepts in time
    D->>A: accept
    A->>P: lock, check again, assign
    A-->>D: 200
  else declines
    D->>A: decline
    A->>Q: queue the order again
  else 30 s pass
    Note over W,P: The sweep marks the offer EXPIRED<br/>and queues the order again
  end
```

**Ranking** (`rankRiders`):

1. Take the online riders around the restaurant from Redis, nearest first.
2. Drop riders who are full, or who declined this order in the last minute.
3. Riders who already had an offer for this order go last. The others are sorted by distance.
4. **Batching:** a rider who is about to collect from the same restaurant, with a drop within 1.5 km, counts as 1 km closer.
5. **Surge:** when 5 or more orders wait and outnumber the free riders, the radius grows from 5 km up to 10 km.

If nobody fits, the order tries again after 2 seconds. When a rider becomes free, the nearby orders that waited longest are queued at once.

**Why a queue and a sweep?** The queue makes dispatch immediate, but it lives in Redis and can lose jobs. The sweep reads the truth from Postgres every second and queues every READY order that is due and has no live offer. The queue gives speed, the sweep gives safety.

## Concurrency

### No order goes to two riders

| Layer | Where |
|---|---|
| The partial unique indexes refuse a second live offer and a second winner | `src/schema.sql` |
| Accepting is one transaction that locks the rows and checks everything again | `resolveOffer` |
| An offer belongs to one rider, so anyone else gets 404 | `resolveOffer` |

Two workers that handle the same order at the same moment:

```mermaid
sequenceDiagram
  participant W1 as Worker 1
  participant P as Postgres
  participant W2 as Worker 2
  W1->>P: lock order (FOR UPDATE)
  W2->>P: lock order (FOR UPDATE)
  Note over W2,P: Worker 2 waits
  W1->>P: no live offer, so insert one, COMMIT
  P-->>W2: lock granted
  W2->>P: is there a live offer?
  P-->>W2: yes
  Note over W2: Stops, changes nothing
```

### No rider goes over capacity

Load is counted from `orders` and `offers` while the rider row is locked (`riderLoad`). There is no stored counter that could drift. A live offer reserves a slot. The lock and the count are two separate statements, because the count must see what the previous lock holder committed.

### No deadlocks

Every path locks in the same order: **order, offer, rider**. The sweep takes its rows with `SKIP LOCKED`, so one stuck transaction cannot stop the others.

### No late accept

The expiry is compared with `clock_timestamp()`, not `now()`. In Postgres, `now()` is the start of the transaction, so it would ignore time spent waiting for a lock. The final `UPDATE` checks the time once more, because the wait for the rider's lock can outlast the offer.

### Offer states

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> ACCEPTED : rider accepts in time
  PENDING --> DECLINED : rider declines
  PENDING --> EXPIRED : 30 s passed
  PENDING --> CANCELLED : order was cancelled
  ACCEPTED --> ABANDONED : rider went offline before pickup
```

`ABANDONED` takes the old offer out of the "one accepted" index, so the next rider can win the order.

## Locations and live tracking

A ping never touches Postgres. One Redis round trip overwrites the position and publishes it. Memory therefore depends on the number of riders, not the number of pings.

```mermaid
sequenceDiagram
  participant D as Rider
  participant A as API
  participant R as Redis
  participant P as Postgres
  participant C as Customer (SSE)

  C->>A: GET /api/orders/:id/track
  A->>R: subscribe to the order
  A->>P: read the order
  A->>R: subscribe to its rider
  A-->>C: snapshot
  loop every 5 s
    D->>A: ping
    A->>R: save and publish
    R-->>A: message
    A-->>C: location, new ETA
  end
  Note over A,P: A status change publishes on the order channel.<br/>The stream then reads the order again.
  A-->>C: DELIVERED, stream ends
```

- **Subscribe first, then read.** A change between the two steps cannot be missed.
- **Messages are signals, not data.** A status message is empty, and the stream reads the order from Postgres. It also does so every 10 seconds and whenever Redis reconnects, so a lost message does little harm.
- **Any instance can serve any stream,** because positions and changes travel through Redis.
- **A slow client** skips positions, but never a status.

**ETA** (`etaSeconds`): remaining preparation time, 5 minutes for finding a rider until there is one, travel, and 2 minutes for each handover. Travel is the straight line times 1.3 at 25 km/h. For a rider with several orders, it assumes they always drive to the nearest next stop and counts every stop on the way.

## Payments

```mermaid
flowchart TD
  A[Webhook arrives] --> B{Signature correct and<br/>less than 5 min old?}
  B -- no --> X1[401]
  B -- yes --> C{Order exists?}
  C -- no --> X2[404]
  C -- yes --> D{Event id already saved?}
  D -- yes --> X3[200, duplicate true,<br/>nothing changes]
  D -- no --> E{Amount equals total?}
  E -- no --> X4[422, event not saved]
  E -- yes --> F[Save event and mark PAID<br/>in one transaction]
```

The HMAC covers the raw bytes, because parsing and writing JSON again can change them. A wrong amount rolls the event back, so a corrected one can still count. An order that was cancelled before the payment arrived becomes `REFUND_DUE`.

The provider is a mock, but it pays through this same webhook with a real signature.

## AI support

```mermaid
flowchart LR
  Q[Question] --> M[Groq model]
  M <--> T[3 tools that read<br/>only the caller's orders]
  M --> V{Does every claim match<br/>the tool results?}
  V -- yes --> A[Send the model's answer]
  V -- no --> B[Send the rule-based answer]
  M -- "error, or over 4 s" --> B
```

The model is treated as untrusted. It has no database access, and its tools run with the caller's identity, so no prompt can reach another customer's order. `isGrounded` then checks the answer in code: a claimed status, delay or rider must match a tool result for this order, and every number must appear in one. The check is strict on purpose, because a rejected answer is replaced by a correct rule-based one.

Late orders are explained without a model: `explainDelay` compares the time spent in each stage with a budget.

## Failure handling

| Failure | What happens |
|---|---|
| A job is lost, or the app crashes after saving READY | The sweep finds the order in Postgres and queues it |
| A worker dies during a job | Its transaction rolls back, and the job runs again after a few seconds |
| Redis loses all data | Riders reappear with their next ping, and the sweep refills the queue |
| Redis is away | Orders, statuses and payments work without it. Rate limits are skipped. Pings wait 10 s, then get 503 |
| Postgres restarts | Statements and transactions run again for up to 10 s, then 503 |
| The connection dies during `COMMIT` | Not repeated, because the commit may have worked |
| All database connections are busy for 5 s | 503, not retried, because more work would make it worse |
| A rider disappears before pickup | After 60 s they are offline. After 60 s more, the order goes to the next rider |
| A rider disappears after pickup | The order stays, because the food is with them. Ops sees `RIDER_OFFLINE`, and an admin can cancel it |
| `SIGTERM` | Running requests finish, streams end, exit within 10 s |

The sweep is a loop in the app and not a scheduled job in Redis, because such a schedule would be lost together with Redis.

## Security

- **Passwords:** scrypt with a random salt per user. Login also checks a dummy hash for unknown emails, so response time does not reveal which emails exist.
- **Access:** every route except login, register, the webhook, the docs, the health check and the test hooks needs a JWT. The role is checked first, then the owner of the order.
- **Webhook:** proven by its signature, compared in constant time, before the body is validated.
- **Tracking token in the URL:** accepted only on the tracking route, and query strings are never logged.
- **Rate limits:** per user when the token is valid, otherwise per IP address.
- **Errors:** unexpected ones are logged, and the client sees no internal details.

## Testing

The tests run against a real Postgres and a real Redis. Each file has its own database and Redis index, so files run in parallel.

| File | Covers |
|---|---|
| `test/race.test.ts` | 40 orders and 10 riders with parallel workers, double accepts and stolen offers |
| `test/interleavings.test.ts` | Exact timings: expiry during a lock wait, a busy pool, a lost insert answer |
| `test/resilience.test.ts` | All Postgres connections cut under traffic, Redis wiped during a dispatch |
| `test/postgres-outage.test.ts`, `test/redis-outage.test.ts` | A TCP proxy that refuses, drops or freezes connections |
| `test/availability.test.ts` | Silent, distant and full riders, lost riders, admin cancel |
| `test/dispatch.test.ts`, `test/orders.test.ts`, `test/tracking.test.ts`, `test/support.test.ts` | The behavior of each feature |

`scripts/simulate.ts` drives a running server with moving riders. Every order is sent twice, every offer is accepted twice by its rider and once by another one, and some offers are ignored. It prints the time from READY to assigned and the API latency, and fails if an order went to two riders, a rider went over capacity, an order was not delivered, a tracking stream was incomplete, or any answer was unexpected.

CI runs the type check, all tests, and a small simulation against the Docker image on every push.

## Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| Postgres decides assignments | Transactions, row locks and unique indexes in one place | Every write goes to one database |
| Positions in Redis | Very frequent writes of data that is old after seconds, and GEO search is built in | Can be lost, so it is never the truth |
| One offer at a time | Riders do not race each other, and nobody accepts in vain | Slower when many riders ignore offers |
| Row locks | Conflicts are normal here, and waiting is simpler than retrying | Others wait for the lock |
| SSE, not WebSocket | Data flows one way, over plain HTTP, and browsers reconnect by themselves | No messages from the client |
| Sweep in every instance | Survives a Redis that lost everything | Repeated, harmless work |
| Plain SQL | Locks and partial indexes stay visible | More SQL by hand |

## Scaling

Calculated, not measured:

- **Pings:** 10,000 riders that ping every 5 seconds make 2,000 pings per second, all in Redis.
- **Tracking:** each open stream reads its order every 10 seconds, so 10,000 streams make about 1,000 reads per second in Postgres.

The next steps, in order:

1. One GEO key per city, which spreads the load over a Redis cluster.
2. Read replicas for tracking and order lists.
3. A connection pooler, because each instance opens up to 20 connections.
4. Orders split by city, because orders in different cities never compete for riders.

## Known limits

- **Prices come from the client,** because the brief has no menu. A real system must read them from its own database.
- **Riders poll for offers.** There is no push notification.
- **Assignment is greedy.** Each order takes its best rider now, which is not always best for all orders together.
- **Nothing is cancelled automatically.** An order that is never paid or never accepted waits until someone cancels it.
- **Riders cannot hand back an accepted order.** They lose it only when they go offline, or when it is cancelled.
- **A newer order can rarely overtake an older one.** If a rider becomes free at the moment the older order's last try is ending, its new job is ignored because the old one still exists. It tries again within about 2 seconds.
- **`REFUND_DUE` is only a marker,** tokens cannot be revoked, and distances ignore streets and traffic.
