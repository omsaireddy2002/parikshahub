# Operations

## Where it runs

ParikshaHub runs locally with Docker Compose (`docker compose up --build`); there is no public
deployment, and none is required. The walkthrough is recorded against this local setup. Every number
below was measured on one laptop (Docker Desktop, 8 GB VM) with scaled-down runs (3,000 and 20,000
candidates, plus 9 lakh where noted) and the k6 load test; figures for 9 lakh are extrapolated from
those runs, with the assumptions stated next to each. Production sizing (more worker copies, PgBouncer,
managed Redis and object storage) is described as a plan, not something that was deployed.

## Seat allocation (measured)

Measured locally (Docker Desktop on a laptop, 8 GB VM, one allocation worker), scenario 2 at full
scale: 9,00,100 eligible applicants, 450 centres x 3 shifts = 9,38,790 seats (96% full).

| Step | Time |
|------|------|
| Generate demo data (9 lakh applicants, dev route) | 75 s |
| Read snapshot (keyset pages of 50,000) | 19 s |
| Compute allocation (pure function) | 5 s |
| Insert 9 lakh seat rows (10,000-row `unnest` statements) | 92 s |
| Validate (set-based, same transaction) + commit | 11 s |
| **Whole run** | **126-141 s** |
| Invariant check endpoint (allocation, 9 lakh) | 3-14 s |

Result at seed 42: 5,87,451 candidates got preference 1, 88,026 were placed outside their three
preferences (popular districts overflow), every accessibility need met. A second run on the same
data produced the identical `resultHash`. Peak worker memory about 620 MB (heap limit set to 3 GB).

What breaks first: the insert phase (one CPU-bound worker, ~10,000 rows/s through Prisma). Next
steps if needed: `COPY` instead of `INSERT ... unnest`, and pruning seat rows of old runs.
The invariant check first used `NOT EXISTS` and took over 5 minutes on freshly bulk-loaded tables
(stale statistics, one index probe per applicant); `EXCEPT` plus `ANALYZE` after bulk loads fixed it.

## Admit card release (measured)

Measured locally: Docker Desktop on a laptop (VM with 12 vCPUs, 8 GB), one MinIO, one Postgres.
**All 9 lakh PDFs were not generated on this laptop.** The figures below come from samples (4,000-card
benchmarks with 1, 2 and 4 workers, and 20,000-card scenario runs) and are extrapolated to 9 lakh.

### Generation throughput

Each admit-card worker process runs 2 chunk jobs at once, rendering 4 cards in parallel per job
(pdfkit + qrcode, then a MinIO upload and a conditional UPDATE). One process uses about 1.2 CPUs,
i.e. roughly **30 ms of CPU per card**. A card PDF is about **8 KB** (9 lakh cards ≈ 7 GB).

| Workers | Measured (cards/s) | Where | 9 lakh cards would take |
|---------|-------------------|-------|-------------------------|
| 1 | 35-44 | 4,000-card benchmarks (2 runs) | **5.7-7.1 hours** |
| 2 | 64-110 | 4,000-card benchmarks (2 runs) and a 20,000-card run with no kill | **2.3-3.9 hours** |
| 4 | 83-109 | 4,000-card benchmarks (2 runs) | **2.3-3.0 hours** |

One more 2-worker sample measured 29 cards/s; it overlapped a worker restart after scaling and is
treated as an outlier. Scenario 4 at 20,000 (2 workers until halfway, then 1 while the killed one
was down) averaged 46 cards/s.

**What stops scaling first here:** going from 2 to 4 workers barely helps on this laptop. Mid-run,
the 4 workers each used about 1.2 CPUs and MinIO used about 0.9 CPU: the single local MinIO and the
shared laptop CPU are the limit, not the queue or Postgres (Postgres stayed at 20-35% CPU).

**In production** each worker gets its own CPUs and object storage is S3 or a MinIO cluster.
Assuming the per-worker rate holds (about 40 cards/s), 16 workers would do about 640 cards/s, so
9 lakh cards in about **25 minutes**. That is 640 PUTs/s to object storage and 640 small
transactions/s on Postgres, both comfortable. Generate before announcing the release, not during it.

### Urgent regeneration (Scenario 5)

A photo change during a 20,000-card bulk run: the new card was **GENERATED 272 ms** after the
upload (an earlier run measured 502 ms), while **19,815 of 20,000** bulk cards were still pending.
The reserved urgent slot in each worker means it never waits for a bulk chunk to finish.

### "Where is my admit card?" during generation (Scenario 6)

5,000 status requests (100 concurrent, 1,000 different candidates) while a 20,000-card batch was
generating, against **one** allocation API container:

| Run | Throughput | p50 | p95 | p99 | Errors |
|-----|-----------|-----|-----|-----|--------|
| 1 | 1,109 req/s | 69 ms | 223 ms | 306 ms | 0 |
| 2 | 1,412 req/s | 60 ms | 126 ms | 148 ms | 0 |

Run 2 had a stale-cache bug (see below), so all of its answers were cache hits for GENERATED cards;
run 1 is the honest number (4,932 PENDING answers with queue position, 68 GENERATED with links).

Why it holds: each request is one Redis HGET (plus, for PENDING, a progress number cached for 2 s),
and downloads are presigned URLs straight to object storage, so Postgres is touched only on a cache
miss. 9 lakh downloads in 48 hours is about 5 requests/s on average; even a 100x peak is within what
one container served here, and the API scales horizontally.

### If Redis is wiped

Status reads fall back to Postgres (one indexed query per candidate) and refill the cache as they
go. `POST /internal/admit-cards/rebuild-status-cache` reloads every candidate's latest card in pages
of 10,000. Nothing in Redis is the only copy of anything.

### Things learned while measuring

- **Stale read model after a dev reset (fixed).** The dev data generator's reset deleted cards, then
  recreated the same seeded applicants with new version-1 cards; Redis still held "v1 GENERATED"
  and the old PDFs still existed at the same keys, so status answers pointed at stale cards.
  Scenario 6 passed anyway because it did not compare answers with the real cards. Fixed both: the
  reset clears the admit card cache, and Scenario 6 now checks every answer's card id and that it
  saw PENDING cards. In production cards are never deleted and versions only increase.
- **Scale-down mid-chunk.** `docker compose` gives a container 10 s to stop; a worker finishing a
  200-card chunk needs longer, was SIGKILLed, and its chunk was recovered as stalled about 30 s
  later (correct, but slow). The admit-card worker now has `stop_grace_period: 45s`.

## Answer sheets and scoring (measured)

Measured locally (Docker Desktop on a laptop: 12 vCPU, 8 GB VM; one scoring API container, one
MinIO, one Postgres), with the admit-card workers stopped so PDF rendering did not compete for CPU.
Samples of 10,000-20,000 sheets; the night-time and re-scoring figures are extrapolated.

### Upload and ingestion

| Measurement | Result |
|-------------|--------|
| 1 hub, 10,000 sheets, 16 uploads in flight | 56 s, **177 sheets/s** |
| 2 hubs in parallel, 5,000 sheets each | 56 s, **177 sheets/s combined** |
| 1 hub, 20,000 sheets, 32 uploads in flight | 141 s, 142 sheets/s |
| Scenario 7 / 10 at 20,000 (hub-reported per batch) | 122-142 sheets/s |
| Ingestion lag (last sheet ingested after the last upload) | **0.1 s**: ingestion keeps up |

Each sheet image is about 1 KB here (a real scan is 50-200 KB). More hubs or more parallel uploads do
**not** go faster: during uploads MinIO used about 65% of a CPU while the scoring API sat near 1%, so
the limit is small-object writes to the single local MinIO on Docker Desktop's virtual disk.

**2 lakh sheets a night:** at the measured 140-177 sheets/s, about **19-24 minutes** of upload time,
against a whole night available. In production the object store is S3 or a MinIO cluster (thousands
of PUTs/s) and the scoring API scales horizontally (stateless; every write is idempotent), so the
upload rate grows with API copies until Postgres inserts (one row per sheet) become the limit. With
real 100 KB images, network bandwidth from the hubs (2 lakh x 100 KB = 20 GB a night, about 5.6 MB/s
over 8 hours) matters more than any of these.

### Scoring and re-scoring

Publishing keys for all three shifts and waiting for every process to reach DONE (re-scoring every
scorable sheet, then one normalisation over all of them):

| Scoring workers | 19,902 sheets re-scored + normalised | Throughput |
|-----------------|--------------------------------------|------------|
| 1 | 6.5 s | **~3,000 sheets/s** |
| 2 | 6.5 s | ~3,100 sheets/s |
| 4 | 3.8 s | ~5,300 sheets/s |

Scenario 10 at 20,000: provisional keys scored and normalised everything in 7.1 s; the revised key
(6,642 sheets of shift 1) re-scored and re-normalised all 19,915 candidates in 3.3 s.

At this size a large share of the time is fixed overhead (outbox relay polling, three event hops,
the normalisation insert), which is why 1 and 2 workers measure the same. Scoring itself is cheap:
150 character comparisons per sheet, then one bulk insert per 5,000 sheets.

**Re-scoring 3 lakh sheets** (a revised key for every shift): at 3,000-5,300 sheets/s, about
**1-2 minutes** of re-scoring, plus normalisation (one pass over 3 lakh marks and a 3-lakh-row
insert, estimated 15-30 s from the 20,000-row figures). Re-scoring is Postgres-bound (reading
responses, inserting score rows), so more workers help until Postgres write throughput is reached.

### What breaks first

1. **Object storage writes** (here). Fixed by real S3 / a MinIO cluster.
2. **Postgres inserts** during re-scoring and normalisation at full scale; the score table grows by
   one row per sheet per key version (old scores are kept as history).
3. **A 5 MB manifest limit**: a 20,000-sheet manifest is about 3 MB; larger batches must be split
   (the hub simulator splits at 10,000).

### Things found while measuring

- **1 MB body limit broke the documented 20,000-sheet manifest.** A 10,000-sheet manifest is 1.4 MB;
  the scoring API rejected it (and returned 500 instead of 413). The end-to-end tests passed because
  they use 3,000 sheets. Fixed: scoring accepts 5 MB, and client errors keep their 4xx status.
- **The sweeper raced re-scoring chunks** (Scenario 11 sometimes saw progress jump from 23% to 100%):
  it swept a process whose chunks were still queued, re-scoring the rest of the shift in one big
  transaction. Correct (nothing was scored twice) but it defeated chunking. Fixed: it only sweeps
  once a process has no chunk jobs left; covered by a test.
- **Two identical normalisation versions** from two racing jobs. Fixed by re-checking under the lock.

## Result day (measured)

`docker compose run --rm loadtest` runs k6 against `POST /results/lookup` for 20 s at each of 10,
50, 100, 200 and 400 concurrent virtual users, first from Redis, then forcing the database fallback
(`x-results-source: db`, dev only). Test data: 5,000 random published candidates (real roll numbers
and dates of birth) from a published revision of 20,000 candidates; 10% of requests use a wrong date
of birth and must get 404. "Unexpected" counts any other status, timeouts, or a 200 without a result.
Measured locally (Docker Desktop, 12 vCPU / 8 GB VM), **one** results container, k6 on the same
machine (k6 itself used about 1.2 CPUs at 200 users), admit-card workers stopped.

| Source | Users | Requests/s | p50 ms | p95 ms | p99 ms | Max ms | Unexpected |
|--------|------:|-----------:|-------:|-------:|-------:|-------:|-----------:|
| Redis | 10 | 2,092 | 3.7 | 9.7 | 16.1 | 55 | 0.00% |
| Redis | 50 | 2,646 | 16.7 | 30.7 | 45.6 | 235 | 0.00% |
| Redis | 100 | 2,778 | 32.2 | 58.0 | 83.1 | 664 | 0.00% |
| Redis | 200 | 2,648 | 64.5 | 125.3 | 164.3 | 3,151 | 0.00% |
| Redis | 400 | 2,392 | 117.1 | 201.8 | 278.2 | 15,343 | 0.00% |
| Database | 10 | 849 | 10.7 | 18.2 | 25.0 | 49 | 0.00% |
| Database | 50 | 1,197 | 38.7 | 59.7 | 88.3 | 242 | 0.00% |
| Database | 100 | 1,186 | 78.2 | 116.4 | 153.5 | 1,048 | 0.00% |
| Database | 200 | 1,214 | 152.0 | 217.3 | 315.6 | 4,706 | 0.00% |
| Database | 400 | 1,173 | 210.8 | 377.7 | 3,119.0 | 19,246 | 0.00% |

(A repeat 30 s run at 200 users from Redis: 2,710 req/s, p95 105 ms, 0 unexpected.)

**Where it starts to struggle and why.** From Redis, throughput tops out at about **2,700 requests/s
at 100 users**; beyond that, requests queue and latency grows in proportion (p50 doubles from 100 to
200 users, the maximum reaches seconds at 400) while throughput stays flat. During the 200-user run
the results container used **~110% CPU** (one Node.js event loop is saturated: JSON parsing, Express)
while **Redis used 17%**: the limit is the single API process, not Redis. From the database the
ceiling is about **1,200 requests/s**: the container used ~330% CPU (Prisma's query engine threads)
and Postgres ~77% for two to three indexed queries per lookup. No errors at any level, so it degrades
by getting slower, not by failing.

**Against the brief's numbers.** 20 lakh lookups in the first hour is 556 requests/s on average;
assume a peak of 5x in the first minutes, ~2,800 requests/s. One container from Redis is at that
limit, so result day should run **4 results containers** behind a load balancer (stateless; they
scale linearly until Redis, which is far from busy here). Even if Redis fails, the database fallback
alone carries ~1,200 requests/s per container, about 2x the average load. Scoring is not involved
at all (Scenario 12 stops it and every lookup still succeeds).

**At the minute.** Nothing runs at the announced minute: the revision was built, archived and loaded
into Redis when it was scheduled (20,000 rows in under a second here; 9 lakh rows is a 9 lakh-field
hash, roughly 180 MB of Redis, loaded in pages of 10,000). Each request compares the shared clock
with the minute in the pointer, so every instance switches at the same instant. The pointer is
cached in-process for at most 1 s; that only delays seeing a *newly written* pointer, never the minute.

**If Redis is wiped.** Lookups fall back to the database immediately (same answers, see the table).
Within 5 s the results worker reloads every needed revision from the results database and writes the
pointer last; `POST /internal/results/rebuild-read-model` does it on demand. If the results rows
themselves are lost, `POST /internal/results/revisions/{id}/restore` reloads them from the revision's
archive in object storage after checking its sha256.

**Monitoring for result day:** lookup p95 and error rate per container, results container CPU, Redis
memory and hit/miss, the share of requests served from the database fallback (should be 0), and the
read-model sync loop's "pointer written" log line at publication.

## Notifications (measured)

Scenario 13 at 20,015 candidates (seed 42, laptop, 2 notifications-worker copies). Timed from the
minute results went live, so the times include the ResultPublished event, reading the revision file
and creating 20,015 notification rows (about 2 s).

| | SMS | WhatsApp |
|---|---|---|
| Primary notifications | 2,612 (13.1%) | 17,403 |
| All handed to the vendor after | 44.9 s (58/s average, 80/s limit) | 69.0 s (252/s average, 500/s limit) |
| Most requests in any one second (vendor's count) | 88 (limit 100) | 525 |
| Rejected with 429 | 0 | 0 |
| Silently dropped by the vendor | 53 (2.0%) | 0 |
| Reached by fallback | 53 by WhatsApp, 2 minutes later | none needed |
| Re-sent on the same channel | 0 | 0 |

Result: 20,015 of 20,015 reached on at least one channel, 0 unreached, no duplicate per channel.

**Extrapolation to 9 lakh.** At the limiter rates (DR29): SMS 1,17,000 at 80/s = 24.4 min, WhatsApp
7,83,000 at 500/s = 26.1 min, plus 2 minutes for the last dropped SMS to fall back: inside 30 minutes.
**At the rates measured on this laptop it would not fit**: SMS 33.5 min, WhatsApp 51.7 min. The vendors
are not the limit here. Every send is a database read plus a conditional update, and Postgres (170% CPU),
both workers and the admit-card workers (still rendering cards for the freshly seeded candidates) shared
one 8 GB Docker VM. So the assumption is that, with 4 worker copies and a database that is not shared
with the rest of the platform, the 500/s WhatsApp limit is reached. That has not been measured.

**What broke first, and was fixed.** The first runs used 50 in-flight WhatsApp sends per worker. The
single-process vendor simulator could not answer in time, 1,287 sends hit the 5 s client timeout, and
exponential back-off stretched sending to 15 minutes. Worse, a receipt that arrived before the worker
had recorded SENT was ignored, so 713 notifications waited 10 minutes and their candidates were sent a
needless SMS fallback. Fixes: a receipt now counts even for a notification still QUEUED; 5 SMS and 20
WhatsApp sends in flight per worker; a 15 s timeout (a retried send is safe: same idempotency key).
SMS at 9 per 100 ms (90/s) produced 35 429s in 3,065 requests (network jitter bunched requests into the
vendor's sliding second); 8 per 100 ms produced none.

**Departments (Scenario 14, 2,015 candidates).** 40 departments x 3 revisions = 120 webhooks. One department
was down for 24 simulated hours (clock moved in 2-hour steps): 12 failed attempts on its revision 2,
revision 3 waiting behind it, then both delivered in order within one dispatcher pass of it coming back.
0 rejected signatures, 0 re-deliveries.

**Cost of the channel split** (assumed prices, not quotes: SMS Rs 0.25, WhatsApp utility message Rs 0.80):

| Plan | Messages | Cost per publication | Time for 9 lakh |
|------|----------|----------------------|-----------------|
| All SMS | 9,00,000 SMS | Rs 2.25 lakh | 2.5 hours at 100/s |
| DR29 split (13% / 87%) | 1,17,000 SMS + 7,83,000 WhatsApp | Rs 0.29 lakh + Rs 6.26 lakh = **Rs 6.56 lakh** | ~26 minutes |
| Fallbacks | ~2,340 WhatsApp (2% of SMS) | + Rs 1,900 | + 2 minutes |

The 30-minute promise costs about Rs 4.3 lakh more per publication (2.9x). Every corrected revision
notifies everyone again, so a publication with two corrections costs about Rs 20 lakh. Cheaper choices
for corrections would be: notify only candidates whose result changed (the "what changed" data exists),
or send corrections all by SMS over 2.5 hours, since a correction has no 30-minute promise. Neither is
built.

## Objections and refunds (measured)

Scenario 9, 12,000 objections from 4,000 candidates (seed 42, laptop, one payments worker):

| Step | Measured |
|------|----------|
| Filing (3 questions per candidate, 50 at a time) | 12,000 objections, one ObjectionFiled per filing |
| Paying: create order, capture at the gateway simulator, two callbacks each (1,200 second copies late) | 1,000 s, about 12 payments/s |
| Decisions: 12 questions upheld, 18 rejected | 4,824 paid objections to refund |
| Refunds, with the payments worker killed after 50 | all 4,824 refunded once; 0 on rejected questions; gateway ledger agrees |

**What is slow, and why it is acceptable.** Paying runs at about 12/s here. Each payment holds the fee's row
lock while it calls the gateway (create order), on purpose: that is what stops a second order for the same
fee (Scenario 1). 12,000 objections arrive over the objection window (days), not in a burst, so this is far
above need. If it were needed: more payments API containers (the lock is per fee, not global).
**Refunds** are sent by the payments worker in batches of 50, each refund with its own id as the gateway's
idempotency key; a worker killed mid-batch rolls the batch's status updates back, and the retry gets the
same refunds back from the gateway rather than new ones.

## What scales and what breaks first

Summary of the measured sections above.

| Area | Scales by | Breaks first (measured or reasoned) |
|------|-----------|-------------------------------------|
| Result lookups | more stateless results containers; Redis serves every lookup | one container's Node.js event loop at about 2,700 req/s; the database fallback at about 1,200 req/s ([Result day](#result-day-measured)) |
| Admit card generation | more admit-card workers | CPU per card (about 30 ms) and, on this laptop, the single local MinIO ([Admit card release](#admit-card-release-measured)) |
| Sheet upload and ingestion | more scoring workers; hubs upload in parallel | hub bandwidth for real 100 KB images ([Answer sheets and scoring](#answer-sheets-and-scoring-measured)) |
| Allocation | one run at a time by design (advisory lock); about 2 minutes for 9 lakh | not a throughput problem: a run is all-or-nothing and repeatable ([Seat allocation](#seat-allocation-measured)) |
| Notifications | more notifications workers, bounded by the vendors' limits (SMS 80/s, WhatsApp 500/s) | on this laptop, the database writes per send, not the vendors: 9 lakh in 30 minutes is designed for but not proven here ([Notifications](#notifications-measured)) |
| Objection payments | more payments API containers (the lock is per fee) | about 12 payments/s per laptop, far above need ([Objections and refunds](#objections-and-refunds-measured)) |
| Everything | | PostgreSQL connections: every process keeps its own pool; `max_connections` is 300 here and ran out at 100; production needs PgBouncer |

## How queues drain

Every queue is BullMQ on Redis ([events.md](events.md#queues-and-retry-rules)): retries with exponential
back-off, then a per-queue dead-letter queue with an error log line, so a poison message never blocks
the rest. Work that must not run faster than a partner allows is held by a global limiter in Redis
(SMS 80/s, WhatsApp 500/s), so extra work waits in the queue instead of being lost or flooding the vendor.
Sweepers re-enqueue anything left behind by a crash (pending admit cards and chunks every 30 s,
received sheets and open re-scoring processes every 30 s, stale gateway orders every 30 s, refunds every
10 s in batches of 50, notification receipts and department deliveries every 2 s). Urgent work has its
own queue with a reserved consumer (photo changes, moved candidates). Measured drain rates are in each
section above: admit cards about 40 cards/s per worker, sheets 120-180/s, SMS 80/s, refunds in batches.

## Keeping marks and money correct

- **Money (invariant 1):** one fee per applicant and purpose (unique key), a per-fee row lock while
  paying, the gateway transaction id as the callback idempotency key, reconciliation of stale orders,
  refunds unique per charge (and one per upheld objection) sent with an idempotency key; checked by
  payments' invariant endpoint and, independently, by the gateway simulator's ledger.
- **Seats (invariants 2, 3):** a pure deterministic algorithm, one transaction per run, unique keys and
  a pre-commit validation; cancellations are derived runs that are re-derivable.
- **Marks (invariants 4-6):** sheet id + content hash decide duplicate or conflict; one score per sheet
  per key (unique key); re-scoring completes by counts; normalisation is versioned, follows the
  board-confirmed rules (solution.md DR18), and is recomputed independently by the scenario runner.
- **Results (invariants 6, 7):** published only when scoring's readiness is all green; rows immutable
  (database trigger) with a checksum and an archive copy; every correction is a new numbered revision.
- **Everywhere:** state and events never disagree (transactional outbox); consumers are idempotent;
  every service exposes `GET /internal/invariants`, and the scenario runner checks all of them after
  every scenario ([run-all-output.txt](run-all-output.txt)).

## Monitoring and alerts

What exists today: JSON logs with a trace ID on every line (one ID follows a request through events and
jobs); `/health` per service (database and Redis); an error log line for every dead-lettered job;
`GET /internal/invariants` per service; AlertRaised events shown to the right role (corrupt sheets to the
scanning operator, failed department deliveries to the controller); admit card progress and the
notifications report endpoints.

What production would add (not built): metrics and dashboards (request rate, p95 and error rate per
service, queue depth and age per queue, DLQ size, vendor 429s and receipt rates, Postgres connections),
and alerts on: any DLQ entry, any failed invariant check (run every few minutes), queue age above a
threshold (admit cards, notifications), lookup p95 or error rate on result day, refunds pending longer
than an hour, and unreached candidates after a publication.

## Rough monthly cost (estimate)

**Estimate only: every price below is an assumption, not a quote.** Assumed: a managed cloud in India,
USD 1 = ₹85, prices rounded; sized for the peak months (application, admit card release, result day),
smaller the rest of the year.

| Item | Assumption | Per month (estimate) |
|------|------------|----------------------|
| App containers | 3 nodes of 8 vCPU / 32 GB running services and workers (scaled up for peak days) | about ₹50,000 |
| PostgreSQL | managed, 4 vCPU / 32 GB, high availability, 500 GB | about ₹60,000 |
| Redis | managed, 2 nodes, 13 GB | about ₹25,000 |
| Object storage | about 200 GB (9 lakh sheet images at 100-200 KB, 9 lakh admit cards at 8 KB, archives) plus requests | about ₹1,500 |
| Load balancer, logs, backups, egress | 9 lakh admit card downloads, logs kept 30 days | about ₹15,000 |
| **Infrastructure total** | | **about ₹1.5 lakh a month** |
| Notifications per publication | DR29: 1,17,000 SMS at ₹0.25 + 7,83,000 WhatsApp at ₹0.80 (assumed prices) | **about ₹6.56 lakh per publication** (₹2.25 lakh if all by SMS, but 2.5 hours) |

The largest variable cost is notifications, not infrastructure: every corrected revision notifies every
candidate again, so a publication with two corrections costs about ₹20 lakh in messages (see
[Notifications](#notifications-measured)).

## Peak-day login surge (design, not load-tested)

Logins are CPU-heavy on purpose: passwords are checked with bcrypt (cost factor 10, `bcryptjs` in the
identity service). Measured on this laptop, one check takes about 115 ms of CPU, so one core handles
roughly 8 logins per second. The design keeps logins off the hottest paths:

- **Result lookups need no login:** roll number + date of birth, served from Redis (DR23, DR26), so the
  result-day peak never touches identity.
- **Stateless tokens:** identity signs 15-minute JWTs that every service verifies locally, so identity
  is the only place logins cost CPU and it scales horizontally (add containers behind the proxy).
- **Scale ahead of known peaks:** admit card release and the day before the exam are known dates; run
  more identity containers then (for example, 20 cores give roughly 160 logins per second).
- **Rate limits:** today, 10 failed logins per username per 15 minutes lock that username (counted in
  Redis, HTTP 429). There is no per-IP login limit yet; one would be added for the peak.
- **A waiting room** (a queue page in front of login) is the fallback if logins arrive faster than the
  identity containers can check them; not built.
