# Webhook Idempotency Toolkit

A small, dependency-light Express + TypeScript middleware that makes webhook
endpoints safe against duplicate deliveries — the retries that payment
providers (Stripe, PagSeguro, Mercado Pago, and basically every other async
webhook sender) are guaranteed to do sooner or later.

## The problem

Payment providers notify your backend of events — "payment approved",
"refund issued", etc — by POSTing a webhook to your server. The network
between the provider and your server is not reliable, and your server is not
guaranteed to respond fast enough:

> Mercado Pago sends a `payment.approved` webhook. Your server receives it,
> starts processing — debiting the customer's balance, creating an order,
> queuing a confirmation email — but a slow database write means you don't
> send back `200 OK` before the provider's timeout (a few seconds, typically).
> The provider has no way to know whether you actually got it, so it does the
> only safe thing from *its* side: it retries the exact same webhook a few
> seconds later. And again after that, with backoff, if it keeps timing out.
>
> Without protection, your server treats each retry as a brand-new event: the
> customer gets charged three times instead of once, three orders get
> created, three confirmation emails go out. The provider did the right
> thing (better a duplicate than a lost event) — the bug is on your side for
> not being ready for duplicates.

This is not a hypothetical edge case — it is the documented, expected
behavior of every major webhook sender, which is exactly why Stripe (and
others) ship an `Idempotency-Key` convention and a matching `event.id` on
every webhook body.

## The solution

**Idempotency key + cached response.** Every webhook event carries (or is
given) a key that uniquely identifies *that event* — not that HTTP request,
that *event*. The first time a key is seen, the handler runs for real and its
response is cached against that key. Every subsequent request with the same
key — no matter how many retries, no matter how far apart in time, up to a
configurable TTL — gets back the exact same response, without the handler
running again.

```
1st delivery  -> key not seen before -> handler runs -> charge created -> response cached
2nd delivery  -> key already completed -> handler SKIPPED -> cached response replayed
3rd delivery  -> key already completed -> handler SKIPPED -> cached response replayed
```

If a retry lands *while the first delivery is still being processed*
(a genuinely concurrent request, not a later one), this toolkit replies
`409 Processing` immediately instead of making it wait. See
[Concurrency strategy](#concurrency-strategy-409-not-a-queue) below for why.

## Usage

```ts
import express from "express";
import { idempotencyGuard, InMemoryIdempotencyStore } from "./src";

const store = new InMemoryIdempotencyStore();

app.post(
  "/webhooks/payment",
  idempotencyGuard(store, { extractKey: (req) => req.body?.event?.id }),
  (req, res) => {
    // Your normal handler — runs at most once per event.id, guaranteed.
    res.status(201).json({ chargeId: createCharge(req.body) });
  },
);
```

That's the whole integration: wrap the route with `idempotencyGuard(store,
options)` and keep writing your handler exactly as you would without it.

By default the key is read from the `Idempotency-Key` header (configurable
via `headerName`); pass `extractKey` when the provider instead puts a unique
id in the body, which is the common case for payment webhooks (Stripe's
`event.id`, Mercado Pago's `data.id`, etc).

### API

```ts
idempotencyGuard(store: IdempotencyStore, options?: {
  headerName?: string;                        // default: "Idempotency-Key"
  extractKey?: (req: Request) => string | undefined;
  ttlMs?: number;                              // default: 24h
  onMissingKey?: "reject" | "passthrough";     // default: "reject" (400)
}): RequestHandler
```

`IdempotencyStore` is a small abstract interface (`tryReserve` / `get` /
`complete` / `release`) — see [`src/store.ts`](src/store.ts). The bundled
`InMemoryIdempotencyStore` is the default implementation, used by the demo
and the tests.

## Concurrency strategy: 409, not a queue

If two requests for the *same* key arrive while the first is still being
processed, the second one gets an immediate `409 { error: "processing" }`
instead of being queued/blocked until the first finishes. This is a
deliberate choice, not a shortcut:

- Blocking requires holding an HTTP connection open plus an in-process
  "waiter" per pending key — that doesn't survive multiple server instances
  (which is exactly the situation a production deployment is in), and risks
  pile-ups if the handler is slow.
- Webhook providers already treat a non-2xx response as "retry later, with
  backoff" — a `409` is a legitimate, correct signal for that. It reuses the
  retry mechanism the provider already has instead of inventing a second,
  bespoke waiting mechanism on top of it.
- It stays correct whether the store is the in-memory `Map` used here or a
  distributed one (Redis) in production — there's no shared "waiter list" to
  keep consistent across processes.

See the doc comment on `idempotencyGuard` in [`src/idempotency.ts`](src/idempotency.ts)
for the full reasoning.

## Running the demo

The demo is a toy payment webhook receiver (`demo/payment-webhook-server.ts`)
that "charges" an in-memory account, plus a script
(`demo/simulate-retries.ts`) that fires the *same* webhook event 3 times in a
row — exactly what a payment provider does when it doesn't get a timely 200.

```bash
npm install
npm run demo
```

This starts the server, runs the retry simulation against it, and shuts the
server down. Expected output (charge id and event id will differ per run):

```
Simulating a payment provider retrying webhook event "evt_ca9348af-..." 3 times (same event, same key).

  Attempt #1 -> HTTP 201 (processed fresh)
    {"received":true,"chargeId":"4626d3c4-...","amount":150,"newBalance":9850}
  Attempt #2 -> HTTP 201 (replayed from cache)
    {"received":true,"chargeId":"4626d3c4-...","amount":150,"newBalance":9850}
  Attempt #3 -> HTTP 201 (replayed from cache)
    {"received":true,"chargeId":"4626d3c4-...","amount":150,"newBalance":9850}

All 3 responses have the same status + body (no reprocessing on retries 2 and 3)? YES

Final server state after 3 retried deliveries of the SAME event:
  Charges actually created: 1 (expected: 1)
  Account balance: 9850 (expected: 10000 - 150 = 9850, debited exactly once)

SUCCESS: idempotency guard collapsed 3 retried deliveries into exactly 1 processed charge.
```

Note the `chargeId` is identical across all 3 attempts, and exactly **1**
charge is recorded despite **3** deliveries of the same event.

If you'd rather run the two pieces separately (e.g. to poke the server
manually with `curl`), that works too:

```bash
npm run demo:server      # terminal 1
npm run demo:simulate    # terminal 2
```

## Running the tests

```bash
npm test
```

Covers: single execution per key, identical cached response on replay,
independent processing for different keys, `409` on genuinely concurrent
requests for the same key, TTL expiration allowing reprocessing, a custom
body-based key extractor, and reservation release when the client
disconnects before the handler responds (so a later retry isn't stuck
forever behind a reservation that will never complete).

## Production notes

- **`InMemoryIdempotencyStore` is for the demo/tests only.** It lives in a
  single process's memory: state is lost on restart/redeploy and isn't
  shared across multiple instances behind a load balancer — which defeats
  the purpose, since a retry can easily land on a *different* instance than
  the original request.
- In production, swap it for something shared:
  - **Redis**, using `SET key value NX PX ttlMs` for the atomic reservation
    (`tryReserve`) and native TTL for expiration — see the fully-documented
    `RedisIdempotencyStoreExample` reference implementation in the doc
    comment at the bottom of [`src/store.ts`](src/store.ts) (no Redis
    dependency is installed; it's a reference, not wired up).
  - **A relational table** with a `UNIQUE` constraint on the idempotency key
    column — the `INSERT` itself becomes the atomic reservation (a duplicate
    key throws a constraint violation instead of inserting), and a
    `processed_at`/`expires_at` column handles TTL/cleanup.
- Either way, the `IdempotencyStore` interface (`tryReserve`/`get`/`complete`/`release`)
  is the only thing `idempotencyGuard` depends on, so the swap doesn't touch
  any request-handling code.

## License

MIT
