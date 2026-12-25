# Retrybell: webhook delivery service

Status: stages 1 to 4 of 8 are built. The demo is live at https://retrybell.onrender.com.

A webhook is a message one app sends to another when something happens, such as "booking confirmed". Sending one is easy. Making sure thousands arrive, while some receivers are slow, broken or offline, is hard.

Retrybell does that job. An app sends it an event once. Retrybell signs it, delivers it to every customer address that asked for it, tries again when a delivery fails, shows each attempt live, and lets people send events again later.

Tidebill, project 1, receives webhooks. This project is the sending side.

## Who uses it

| Person | What they do |
|---|---|
| **Developer at a software company** | Sends events through the API, watches deliveries, finds out why one failed |
| **That company's customer** | Opens a private page, adds their own web address, picks events, sees their own deliveries and sends failed ones again |
| **Operator (you)** | Watches the queue, the workers and blocked addresses |

In this plan, the software company is the **sender**, the customer's web address is the **endpoint**, and one event going to one endpoint is a **delivery**. A delivery can take several **attempts**.

## What it must prove

| Claim | Proof |
|---|---|
| An accepted event is never lost | A test that kills workers and empties Redis in the middle of a run, then counts every delivery |
| One slow receiver does not delay the others | A load test with and without the protection, with both results published |
| Retries are sensible | Tests with a controlled clock, and a dashboard that shows each wait |
| It cannot be used to reach private systems | Tests that try many disguised private addresses and expect every one to be refused |
| A receiver can trust the message | Signatures checked with the public Standard Webhooks library, not only our own code |
| Problems are easy to find | From "a customer says nothing arrived" to the exact reply in three clicks or fewer |

## The hardest problems and their rules

### 1. Delivery at least once

If a receiver handles a message but its reply is lost, we cannot know it arrived. We can risk losing messages or risk sending one twice. We choose twice, and say so clearly.

1. The event and all its deliveries are saved in PostgreSQL in one transaction. Only then does the API answer "accepted".
2. **PostgreSQL is the record. Redis only decides what to send next.** If Redis loses everything, the waiting list is rebuilt from PostgreSQL.
3. A worker borrows a delivery for 60 seconds. An attempt may last at most 15 seconds. If the worker dies, the loan ends and another worker takes over.
4. Each loan has its own number. A worker that wakes up late cannot overwrite a newer result.
5. The message ID stays the same on every attempt, so a receiver can ignore repeats.
6. A sender can attach its own key to an event. The same key and content within 24 hours returns the first event. The same key with different content is refused.

### 2. Retries with growing waits

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Wait before it | none | 5 s | 5 min | 30 min | 2 h | 5 h | 10 h | 14 h | 20 h | 24 h |

This is the example schedule in the Standard Webhooks guide. It covers about three days, long enough to survive a weekend outage.

1. Up to 20 percent is added to each wait at random, so failed deliveries do not all return at the same moment.
2. Only a reply from 200 to 299 is a success. Redirects count as failures and are never followed.
3. If the receiver says how long to wait, we wait at least that long, up to 24 hours.
4. Reply 410 means "stop", so the endpoint is paused at once. Its deliveries are held until someone resumes it.
5. An attempt lost in a crash counts. Otherwise a message that crashes workers could do it for ever.
6. After the last attempt, the delivery is marked failed and kept. It is never silently dropped.

### 3. Ordering

Strict order and fast delivery work against each other. If one message is stuck, everything behind it must wait.

1. By default, order is **not** promised. Every message carries the time its event happened, so receivers can sort.
2. A sender can add an **order key**, such as `booking_1042`. Deliveries with the same key to the same endpoint go one at a time.
3. Different keys do not wait for each other. One stuck booking does not stop the rest.
4. Places in the line are given in PostgreSQL while the key is locked, so two events arriving together still get a clear order.
5. If a delivery uses up its attempts, its line stops. A person chooses "Try again" or "Skip". The dashboard shows how many are waiting behind it.
6. An event sent again by hand is marked as a replay and is outside the order promise.

### 4. One slow receiver must not block others

1. Each endpoint has its own waiting line. Workers take turns between endpoints instead of using one long line.
2. An endpoint has at most 5 attempts running at once, and a sender at most 20.
3. Those limits are not enough alone, because many slow endpoints could still fill every place. So all endpoints that usually take over 2 seconds share at most half the places.
4. After 5 failures in a row, an endpoint rests. One test delivery is sent when the rest ends. Success opens it again. Waiting because of a rest does not use up an attempt.
5. An endpoint that has failed everything for 5 days is paused and shown on the dashboard. Its deliveries wait and are not deleted.
6. When a receiver comes back with thousands waiting, the same limits stop us from flooding it.

These numbers are starting values. The load test may change them, and any change will be explained.

### 5. Blocking private network addresses

Customers choose where we send requests. An attacker could enter an address inside our own network and use us to reach it. This is called server-side request forgery. The protection is part of stage 1, before the first request is ever sent.

1. Only `https` on the normal port 443. No user names or passwords inside the address.
2. The name is looked up, and **every** result must be a public address. One private result refuses the whole delivery.
3. The connection goes to the exact address that was checked. Otherwise a name could look public during the check and turn private a moment later.
4. The check runs for every new connection, not only when the endpoint is saved.
5. Refused ranges include this computer, private networks, link-local addresses (where cloud servers keep secrets), shared carrier addresses, multicast and reserved ranges. The IPv6 versions, and IPv4 addresses hidden inside IPv6, are covered too.
6. Redirects are never followed, because they are an easy way around the check.
7. At most 16 KB of a reply is read and 2 KB is stored, shown only as plain text.
8. For local work, one exact test address can be allowed by a setting. The app refuses to start if that setting is present in production.

A company should also block private ranges in its network settings as a second layer. Free hosting does not offer that, and the case study will say so.

## Signatures

Retrybell follows [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), a public standard, so receivers can use libraries that already exist.

- Three headers: `webhook-id`, `webhook-timestamp` and `webhook-signature`.
- The signature is HMAC-SHA256 over the ID, the time and the exact body.
- Each attempt gets a new time and a new signature. Receivers should refuse old times.
- Every endpoint has its own secret. It is encrypted in the database, because we need to read it to sign.
- When a secret is changed, both old and new work for 24 hours.

## Technology

| Part | Choice | Reason |
|---|---|---|
| API and workers | Node.js, TypeScript, Fastify | Most of the work is waiting for replies, which Node.js handles well. No finished project here uses a Node.js server |
| Database | PostgreSQL, with Kysely for typed queries | The permanent record. Queries stay close to SQL, which is easier to explain |
| Queue | Redis, with our own small Lua scripts | A script runs as one step, so two workers cannot take the same delivery |
| Sending | undici | Lets us control which network address is used, which rule 5 needs |
| Live logs | Server-sent events, with Redis passing messages between processes | Updates go one way only, so WebSockets would add work for no gain |
| Dashboard | React, TypeScript, Vite | Served by the API from one address, which keeps sign-in cookies simple |
| Tests | Vitest, with real PostgreSQL and real Redis | A pretend Redis can hide the timing faults this project is about |

**Why not BullMQ?** It is the popular Node.js queue and the right choice for many apps. Its fair sharing between groups, with a limit per group, is documented under the paid BullMQ Pro. That is the central problem here, so writing a small version shows more. The interview notes will say when I would choose BullMQ instead.

Exact versions are chosen when stage 1 starts.

## Running Redis

This computer has no Redis, Docker or WSL.

| Where | Choice | Notes |
|---|---|---|
| This computer | [redis-windows](https://github.com/redis-windows/redis-windows), a zip file | No installer or administrator rights should be needed. Version 8.12.2 is about 16 MB. It is a community build, not an official Redis release, and its authors recommend it for local development only. We fix the version and check the file's published fingerprint |
| Fallback | [Memurai Developer](https://www.memurai.com/get-memurai) | Made for Windows and free for development and testing. It installs as a Windows service and stops after 10 days until restarted |
| Automated checks | Redis on Linux in GitHub Actions | Catches anything that differs from the Windows build |
| Live demo | Render Key Value, free plan | Runs Valkey 8, which works with Redis clients. It keeps data in memory only and can restart at any time. Rule 1 is designed for exactly that |
| Fallback for the demo | Upstash Redis, free plan | 500,000 commands a month. A queue that checks for work all day can use these up, so it is second choice |

**Tested on 25 December 2026:** the Redis program runs on this computer. Our copy uses port 6391, since Tidebill's stand-in uses 6390. That stand-in is not suitable here, because this project depends on real Redis timing.

**Local addresses:** API on 8110, dashboard on 5700, PostgreSQL on 5441 with a new database called `retrybell_dev`.

## Hosting

One Docker image on Render, database on Neon, Redis on Render Key Value. Checked on 24 December 2026:

- **Background workers are not free on Render.** In the demo, the API and one worker run in the same process. The code keeps them separate, so a paid setup can run many workers.
- **The free service sleeps after 15 minutes without visitors.** Retries stop while it sleeps and continue when it wakes. The demo says so.
- **Free hours are shared.** The account gets 750 hours a month across all projects.
- **Only one free Redis is allowed per workspace.** Tidebill's live setup does not use it, so it is available.
- **Outgoing data can cost money.** The free workspace includes 5 GB a month and Render bills for more, so the demo has strict size limits.

## Stages

Each stage ends with something working, passing tests, and interview practice notes. Stages with screens also get a browser check at desktop and phone size.

| Stage | What gets built | Working at the end | Main skill shown |
|---|---|---|---|
| 1. First delivery | Local Redis, database, API keys, endpoints, event intake, address blocking, signatures, one worker, a test receiver | An event sent to the API arrives signed, and private addresses are refused | API design, security, data modelling |
| 2. Never lose one | Loans, retries, waits, rebuilding the queue, safe shutdown, repeat-key check | Kill the worker or empty Redis and everything still arrives | Failure handling, Redis scripts |
| 3. See it and go live | Sign-in, dashboard, live log, delivery details, safe public demo | A visitor sends an event and watches it retry | Live updates, interface design, deployment |
| 4. Fair to everyone | A line per endpoint, limits, slow group, resting endpoints | One stuck receiver no longer delays the rest | Concurrency, scheduling |
| 5. Order and replay | Order keys, stopped lines, send one again, send a time range again | A customer recovers from an outage by themselves | Data consistency |
| 6. Customer page | Private link, own endpoints and events, secret changes, code samples for checking signatures | A customer sets up webhooks without help | Permissions, developer experience |
| 7. Load test | Test tools, four experiments, tuning, published results | Measured numbers with charts | Performance testing |
| 8. Finish | Clean-up of old data, health page, security and accessibility checks, case study | A finished product | Running a service |

The demo goes live after stage 3, so there is something to show early.

## Rules that hold in every stage

- An event is saved before it is accepted.
- No code outside one sending module may call a customer's address. An automated check enforces this.
- No database transaction stays open while waiting for a receiver.
- Every attempt is recorded: time, duration, result and the start of the reply. Records are never edited afterwards.
- A sender or customer can only see their own data. Tests try to cross that line on every route.
- API keys are stored as fingerprints and shown once. Secrets and keys never appear in logs.
- Event bodies are limited to 256 KB. Bodies are deleted after 30 days, while the delivery history stays.
- Every waiting list and page of results has a limit.
- Times are stored in UTC. Tests control the clock instead of waiting.
- Stopping a worker lets running attempts finish first.

## Load test

No numbers are claimed yet. These are goals to test, and the real results are published even if a goal is missed.

| Experiment | What happens | Goal |
|---|---|---|
| **Steady flow** | Events arrive at a rising rate until the system falls behind | Find the highest steady rate, and show the typical and slowest 1 percent wait before the first attempt |
| **Slow neighbour** | 50 endpoints, then 1, then 10 of them take 15 seconds to reply. Run with protection off and on | Healthy endpoints wait no more than 20 percent longer than when all are healthy |
| **Crash** | A worker is killed and Redis is emptied during a run | Zero lost. The number of repeats is published |
| **Return after outage** | A receiver comes back with 10,000 deliveries waiting | Never more than 5 at once, and other endpoints are unaffected |

**How it is kept honest**

- Test tools send events and act as receivers, and count what arrived without trusting Retrybell's own records.
- Each run lasts about a minute after a warm-up, and is repeated five times. The middle result and the spread are both shown.
- The computer, versions and settings are published with the scripts, so anyone can repeat it.
- Everything runs on one Windows laptop with a community Redis build. The results show how the design behaves, not what a production server would reach.
- The free live demo is never load tested.

## Public demo

A service that sends requests anywhere is attractive to abuse, so the demo cannot send anywhere outside itself.

- **No typed addresses.** Visitors choose from built-in receivers: healthy, slow, fails twice then works, always fails, and gone. These are fixed in the code and do not weaken the private address rules.
- **No typed messages.** Visitors choose from sample events, so nobody can store or show their own text.
- **Own space.** Each visitor gets a temporary workspace that is deleted after an hour. Nobody sees another visitor's actions.
- **Limits.** 60 events an hour per visitor, plus a total daily limit for everyone, to stay inside the free allowance.
- **Short waits.** The demo uses waits of seconds instead of hours, and says so beside the real schedule.
- **Address check examples.** A page shows which sample addresses are refused and why. It does not accept typed addresses.
- **Registration is closed**, and no email is sent.

## Design

**Idea:** a calm logbook. Most of the screen is quiet, and the deliveries that need a person stand out.

**The memorable part:** every delivery is drawn as a row of marks on one time line, one mark per attempt. The gaps grow, so the waiting pattern is visible at a glance, and an empty mark shows when the next attempt is due. New marks appear live. People who turn motion off see them without animation, and each row has the same information in words.

| Use | Colour | Contrast |
|---|---|---|
| Text | Ink `#14231F` on white | 16.3 to 1 |
| Quiet text | Moss grey `#52635D` on white | 6.4 to 1 |
| Buttons and links | Deep teal `#0B6B5C` on white | 6.4 to 1 |
| Delivered | Green `#1D6F42` on white | 6.2 to 1 |
| Waiting to try again | Amber brown `#8A5200` on white | 6.4 to 1 |
| Failed | Red `#B42318` on white | 6.6 to 1 |
| Held or paused | Violet `#5B4B9A` on white | 7.2 to 1 |
| Field borders | `#7C8D86` on white | 3.5 to 1 |
| Soft background | `#F3F6F4` | |
| Code panel text | `#E8F0EC` on Ink | 14.0 to 1 |

Contrast was calculated from the colour values with the standard accessibility formula. All text passes the 4.5 to 1 minimum, on white and on the soft background, where the lowest is 5.7 to 1. Field borders pass the 3 to 1 minimum for controls. Every status has a word and its own shape, so meaning never depends on colour.

**Type:** Schibsted Grotesk for the interface and JetBrains Mono for IDs, headers and code, served from our own site.

**Deliveries page**

```
+------------------------------------------------------------------+
| Retrybell    Deliveries  Endpoints  Events  Keys      Loftbook v |
+------------------------------------------------------------------+
| 3 need attention     [ All ][ Waiting ][ Failed ][ Held ]  Live *|
+------------------------------------------------------------------+
| Event               Endpoint            Attempts          State  |
| booking.confirmed   Harbour Rooms       |                Arrived |
| booking.moved       Pine Street Hall    | |   |      o   Waiting |
| payment.refunded    Studio Nine         x x   x      x   Failed  |
| booking.cancelled   Pine Street Hall                     Held    |
|                     behind booking.moved                         |
+------------------------------------------------------------------+
```

**Delivery details**

```
+-------------------------------+----------------------------------+
| booking.moved                 |  Attempt 3                       |
| to Pine Street Hall           |  Reply 503 after 240 ms          |
|                               |                                  |
| 1  14:02:10  503              |  Sent headers                    |
| 2  14:02:15  503              |  Sent body                       |
| 3  14:07:42  503   selected   |  Reply (first 2 KB)              |
| 4  due in 27 minutes          |                                  |
|                               |                                  |
| [ Try now ]                   |  Next: tries again at 14:38      |
+-------------------------------+----------------------------------+
```

On phones, the details open as their own page, and the attempts column becomes a line of text such as "3 attempts, next in 27 minutes".

## Name

**Retrybell** is the suggested name. It says what the product does: it rings again when nobody answers.

Checked on 24 December 2026: `retrybell.com` was not registered, and the name was free on GitHub and npm. One web search found no software with this name. This is not a trademark check. Do one before using the name for a real business.

Other names that were free in the same domain, GitHub and npm check, but were not searched on the web: Hookcourier, Relayknock, Ferryhook.

## Not planned

Receiving webhooks from other companies, changing message content on the way, exactly-once delivery, email or SMS delivery, several regions, fixed sending addresses, payment for the service, single sign-on, a mobile app and client libraries in many languages.

## Sample data

- **Loftbook**, a made-up service for booking rooms and studios, is the main sender. A second made-up sender proves that data stays separate.
- About 12 made-up customers with 20 endpoints, and 8 kinds of event, such as `booking.confirmed`, `booking.moved` and `payment.refunded`.
- About 5,000 deliveries over 30 days, created by a script with a fixed starting number so every run is the same.
- The history includes a receiver that was down for a day, one that is always slow, one that is paused and one with a stopped line.
- All names are invented, and sample addresses use `example.com`, which is reserved for this purpose.
