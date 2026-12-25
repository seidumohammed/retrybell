# Retrybell

Retrybell delivers webhooks. An app sends it an event once, and Retrybell signs it and sends it to every customer address that asked for it.

**Built with:** Node.js, TypeScript, Fastify, PostgreSQL, Redis, React.

**Live demo:** https://retrybell.onrender.com (the first visit can take about a minute)

**Status:** stages 1 to 4 of 8. It delivers, retries, recovers from crashes, shares its places fairly between endpoints and shows everything on a live dashboard. Order keys and sending events again come next. See [PLAN.md](PLAN.md).

## What works now

- An API for customers, endpoints and events, with API keys
- Signatures that follow the public [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) format
- Blocking of private network addresses, checked again on every new connection
- Up to ten attempts over about three days, with growing waits
- Recovery when a worker dies or Redis loses everything
- Repeat keys, so a sender can safely ask twice
- Pausing an endpoint that answers 410, and resuming it without losing anything
- Fair sharing: one stuck or failing receiver does not hold up the others
- Request limits for each sender
- A record of every attempt: time, duration, result and the start of the reply
- A dashboard that draws one mark for each attempt and updates live
- A safe demo: each visitor gets a workspace with made-up data for an hour, and nothing leaves Retrybell
- Separate data for each sender, enforced by the API and by the database

## How one event travels

1. The app sends `POST /v1/events`.
2. The event and its deliveries are saved in PostgreSQL in one transaction.
3. Their IDs go into Redis with the time they are due, and the API answers 202, "accepted".
4. A worker takes the endpoint whose turn it is, borrows its oldest delivery for 60 seconds, signs the event and calls the endpoint.
5. The attempt and its result are saved. After a failure, the delivery gets a new due time.

PostgreSQL holds the record. Redis only says what to send next.

## How the places are shared

| Rule | Value |
|---|---|
| Attempts at once for one endpoint | 5, over all workers |
| Attempts at once for one sender | 20, over all workers |
| Endpoints that usually take over 2 seconds | Share at most half of each worker's places |
| New endpoint, or one after a rest | One attempt at a time until it has answered |
| 5 failures in a row | Rests for 1 minute, then one test delivery. Each failed test doubles the rest, up to 30 minutes |
| Nothing but failures for 5 days, and at least 10 | Paused until someone resumes it |

Waiting for a rest does not use up an attempt. Demo receivers rest for 20 to 40 seconds, so that a visitor can watch it. These are starting values, and the load test in stage 7 may change them.

## What happens when something breaks

| Problem | What happens |
|---|---|
| A receiver fails or is slow to answer | The delivery waits and is tried again |
| A worker dies during an attempt | Its loan ends after 60 seconds and another worker takes over. The message may arrive twice, with the same ID |
| That worker was only slow | Its late result is ignored |
| Redis is down | Events are still accepted. A sweep every 10 seconds finds them once Redis is back |
| Redis loses everything | The same sweep fills the queue again from PostgreSQL, including rests |

In a test on 25 December 2026, three real workers received 200 events. Two were killed without warning and Redis was emptied during the run. No event was missing and 7 arrived twice (4 in a second run). Run it with `npx vitest run tests/crash.test.ts`.

## Run it on Windows

You need Node.js 22.13 or later and PostgreSQL 16. The database script expects PostgreSQL on port 5441; set `ADMIN_URL` for another one.

```
npm install
npm run redis -- install
npm run redis -- start
npm run db -- setup
npm run migrate
npm run build
npm run dev
```

Open http://127.0.0.1:8110 for the dashboard and the demo. The API is at the same address. To change the pages and see the result at once, also run `npm run web` and open http://127.0.0.1:5700. In a second terminal, watch a whole delivery:

```
npm run first-delivery
```

To call the API yourself, get a key with `npm run create-sender -- "Loftbook"`. It also prints the sender's ID. To sign in to that sender's dashboard, run `npm run create-user -- snd_... name@example.com`.

To put it online, follow [docs/go-live.md](docs/go-live.md).

## The API

Send the key as `Authorization: Bearer rbk_...`.

| Request | What it does |
|---|---|
| `POST /v1/customers` | Add a customer: `name` |
| `GET /v1/customers` | List customers |
| `POST /v1/customers/:id/endpoints` | Add an endpoint: `url`, `eventTypes` (empty means all). The secret is shown once |
| `GET /v1/customers/:id/endpoints` | List endpoints |
| `DELETE /v1/endpoints/:id` | Remove an endpoint and cancel its waiting deliveries |
| `POST /v1/endpoints/:id/resume` | Start a paused endpoint again and send what it missed |
| `POST /v1/events` | Send an event: `customerId`, `type`, `data`, optional `occurredAt` |
| `GET /v1/events/:id` | One event with its deliveries |
| `GET /v1/deliveries` | List deliveries, with an optional `status`, `customerId` or `attention=true` |
| `GET /v1/deliveries/:id` | One delivery with its attempts |

`POST /v1/events` accepts an `Idempotency-Key` header. The same key and content within 24 hours returns the first event. The same key with different content is refused.

Lists return newest first. Use `limit` and `before` to page through them.

A sender can make 1,200 requests a minute, over all its keys. After that the answer is 429, and `Retry-After` says how many seconds to wait. Change it with `API_REQUESTS_PER_MINUTE`.

## Checks

```
npm run typecheck
npm run lint
npm test
```

The tests use a real PostgreSQL and a real Redis. Some of them listen on port 443 of this computer to test certificates. One builds the program and kills real workers, which takes about a minute.

## Known limits after stage 4

- Just after Redis loses everything, running attempts are not counted, so an endpoint can briefly get more than 5.
- Several quick endpoints that start to hang at the same moment can fill a worker once, until those attempts end.
- A failed delivery cannot be sent again by hand yet. That is stage 5.
- People cannot register or reset a password. The owner creates accounts.
- Workers trust their own clocks. If two differ by more than about 45 seconds, some messages may be sent twice.
