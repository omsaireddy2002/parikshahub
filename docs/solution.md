# ParikshaHub: Solution document

## 1. Requirements derived from the brief

### Fees (Finance, invariant 1, scenario 1)

- R1. Each applicant has exactly one exam fee record. Waived applicants never touch the gateway.
- R2. An applicant is never charged twice. If the gateway nevertheless captures two charges for
  one fee (a real failure mode), we keep one and refund the other, exactly once, automatically.
- R3. Gateway callbacks are authenticated (HMAC), stored raw for audit, and applying one twice,
  late or concurrently changes nothing.
- R4. When the callback and the status query disagree, or a callback is lost, the system still
  reaches the right state without a human, using the controllable clock for timeouts.
- R5. Allocation only considers an application once its fee is settled (`FeeSettled`).

### Seat allocation (Controller of examinations, invariants 2 and 3, scenario 2)

- R6. Capacity is per centre per shift. No centre/shift ever has more candidates than seats.
- R7. Only ELIGIBLE applications (fee PAID or WAIVED) are allocated; each gets exactly one seat.
- R8. Ground-floor needs get a ground-floor seat; scribe needs get a ground-floor seat and a scribe
  slot. If that is impossible the run fails with a report: never a silent unsuitable seat.
- R9. Seats follow district preference, then application time ("fair" = a published, mechanical rule).
- R10. The same data always produces exactly the same allocation, provably (input and result hashes).
- R11. A crash mid-run never leaves a half-written allocation visible, and the retry gives the same answer.

### Admit cards (Admit cards facts, invariant 8, scenarios 4-6)

- R12. Every allocated candidate gets exactly one valid admit card (PDF with photo, centre, shift,
  seat and a QR code), generated in the background for 9 lakh candidates.
- R13. A worker dying mid-run loses nothing and duplicates nothing: no gaps, no second valid card.
- R14. A changed photo regenerates only that candidate's card, ahead of any bulk run; the old card
  becomes invalid (last year: thousands of cards with an old photo).
- R15. Candidates can ask "where is my card?" at any time, including during generation, and get an
  answer quickly without loading Postgres; downloads go straight to object storage.
- R16. Anyone can check a card by scanning its QR code. A replaced or withdrawn card is INVALID
  everywhere, including its printed QR code; a forged QR is rejected; nothing beyond what is printed
  on the card is revealed.

## 2. Conflicts and open questions, and what we decided

| Question | Decision |
|----------|----------|
| Callback says captured, status query says failed: who wins? | A capture always wins. A signed callback, or a status with a transaction id, means money moved. "Failed" only closes an order that is still open; it never undoes a capture. So FAILED -> PAID is an allowed fee transition. |
| Applicant retries while an earlier order's outcome is unknown | Never open a new order until the gateway has answered about every open one. If the gateway cannot be reached, refuse (503) rather than risk a second charge. |
| Create-order call times out: did the order exist? | We store the order (CREATING) before calling the gateway and use our own id as the gateway's merchant order id, so we can always ask about it later. |
| Two captures for one fee | Keep the first that settled the fee, refund the other. Refund is unique per gateway transaction and sent with an idempotency key, so it happens exactly once. |
| Who stamps the application time (the allocation tie-breaker)? | The server, from the controllable clock. Never the client. |
| Fee waiver eligibility | Taken from the application as declared. Verifying the category certificate is out of scope (documented limitation). |
| "Allocate by preference, then application time" vs "accessibility needs must be met" | Accessibility first. Candidates who need a scribe, then a ground-floor seat, are placed before everyone else regardless of when they applied, because the seats they need are scarce and the need is a hard constraint. Within each group the brief's rule (application time) applies. |
| What if no preferred district has a seat? | The brief is silent. We place the candidate in the first district (in code order D01..D30) that has a suitable seat and mark it "outside preference" (counted per run, shown on the applicant's seat) rather than leaving them without a seat. A fixed order is mechanical and explainable; "nearest district" would need geography we do not have. |
| Which centre inside a district? | The brief is silent. Most free seats (of the kind needed), ties by centre id then shift: spreads candidates evenly instead of filling centres one by one. |
| Which shift? | Treated like a centre choice (each centre/shift is a slot). Candidates do not choose shifts. |
| Applications with identical times | Final tie-breaker: applicant id. Arbitrary but fixed, so reruns agree. |
| Allocation re-run: reissue every card? | No. Only candidates whose centre, shift or seat changed get a new version (old one SUPERSEDED); candidates with no seat any more are WITHDRAWN; everyone else keeps their card. Reissuing 9 lakh identical cards would flood candidates and notifications for nothing. |
| A card is printed and then replaced: how can the paper copy become invalid? | The QR code holds only the card id, version and a signature; validity is decided at scan time from the database. A superseded card's QR answers INVALID with the reason and the current version number. |
| What does /verify reveal? | Only what is printed on the card: name, centre, district, shift. Not the photo, date of birth or application details. |
| Photo change while the card is still PENDING in a bulk run | Same as after generation: the pending card is superseded and version + 1 goes on the urgent queue; the bulk job skips the superseded card. |
| A candidate's photo is missing from storage | New applications must reference a photo that already exists (checked at submit). If a photo is missing at render time the card is not generated (no card without a photo); it stays PENDING with last_error, counts as `failed` in progress, and the sweeper retries. |
| Accessibility that cannot be met anywhere | The whole run fails with a report listing who could not be placed and why. An operator must add capacity (e.g. ground-floor seats) and re-run. |

## 3. Architecture diagram

To come.

## 4. Service and worker boundaries

| Service | Owns | Why |
|---------|------|-----|
| allocation | applications (preferences, accessibility, application time) | these are exactly the inputs to seat allocation |
| payments | fees, gateway orders, refunds, raw callbacks | money has its own consistency rules and audit needs |
| scoring | (to come) | |

Workers: `payments-worker` (ApplicationSubmitted consumer, reconciliation, refunds),
`allocation-worker` (FeeSettled and AllocationCompleted consumers, allocation runs), `admit-card-worker`
(renders PDFs; 2 copies by default). Each is a separate process from the same image.

Admit cards live in the allocation service: a card is the printed form of a seat, and it needs the
applicant's name and photo key (applications) and the seat (allocation), both owned there. Rendering
runs in its own worker container because it is CPU-heavy (about 30 ms of CPU per card) and must
scale independently of the API and of allocation runs.

Allocation runs live in the allocation service (not a separate service) because they read
applications and centres, which allocation owns: a separate service would need a copy of 9 lakh
applications. They run in the allocation worker, on their own queue, so a long run never blocks the API.

## 5. Decision records

**DR1. BullMQ on Redis as broker and work queues.** One dependency the stack already requires,
with retries, back-off, priorities, schedulers and delayed jobs built in. Durable enough with AOF
and `noeviction`. Delivery is at-least-once; correctness comes from the outbox and idempotent
consumers, not from the broker.

**DR2. Transactional outbox + idempotent consumers.** A service's state and its events can never
disagree, and duplicates are harmless.

**DR3. Per-applicant row lock during "pay".** The fee row is locked (`SELECT ... FOR UPDATE`)
while the pay flow talks to the gateway. This queues up concurrent "Pay" clicks for one applicant,
so they cannot open two orders. The lock covers one row, so applicants never block each other.
The cost: a slow gateway holds one DB connection per in-flight payment, for up to the 2s client timeout.

**DR4. Reconciliation and refunds run on BullMQ job schedulers.** One job per interval, whichever
worker copy is free takes it. Dev-only admin endpoints run a pass on demand for tests and demos.

**DR5. The scenario runner is an outside client.** It uses only documented HTTP endpoints
(public, admin, internal and simulator admin), never a database, and checks invariant 1 both from
payments' records and from the gateway simulator's ledger (the money as the bank sees it).

**DR6. Deterministic allocation algorithm.** Pure function, no randomness, no clock, no reliance on
database row order or Map/Set iteration order (inputs are sorted first; maps are read only by key;
strings are compared with `<`, never `localeCompare`). Order: scribe needs, ground-floor needs,
everyone else; then application time; then applicant id. For each candidate: preference 1, 2, 3,
then districts D01..D30 marked "outside preference"; inside a district the centre/shift with the
most free seats of the kind needed (ties: centre id, shift). Seats are numbered 1, 2, 3... in
placement order and seats 1..groundFloorSeats are the ground floor, so accessibility candidates
(placed first) always get ground-floor numbers. `inputHash` (sorted snapshot + algorithm version)
and `resultHash` (sorted applicantId, centreId, shift, seat) let anyone verify a re-run.
*Trade-off:* greedy, not optimal: an early candidate can take a seat a later one wanted, by design
(that is what "by application time" means). *Alternative considered:* placing accessibility
candidates by application time together with everyone else; rejected because it can make a
satisfiable instance fail.

**DR7. Capacity enforced in the database, three ways.** Unique `(run, applicant)` and
`(run, centre, shift, seat)`; `CHECK (seat_number >= 1)`; a foreign key to the centre/shift;
and the upper bound (`seat_number <= capacity`, ground-floor and scribe limits) checked by one
set-based query inside the same transaction, before commit. A CHECK cannot reference another
table, and a per-row trigger would run 9 lakh times; the single query does the same check once and,
because the rows are not visible until commit, nobody can observe a violating state.

**DR8. A run is one transaction under an advisory lock.** Snapshot read, all seat rows (10,000-row
`unnest` inserts), validation, the switch of the ACTIVE run (partial unique index: at most one) and
the AllocationCompleted outbox row commit together or not at all. `pg_advisory_xact_lock` makes a
second run wait for the first. If the worker is killed, Postgres rolls back and releases the lock;
BullMQ re-queues the stalled job and the deterministic algorithm recomputes the same result.
*Cost:* one long transaction (seconds to a minute at full scale) and the whole run redone after a
crash, instead of resuming; acceptable for a job that runs a handful of times per exam.

**DR9. Demo/scale data generator bypasses payments.** `POST /dev/allocation/seed` (dev only) writes
ELIGIBLE applicants straight into allocation, marked `source = GENERATED`, with no fee in payments.
It exists so allocation can be tested at 9 lakh without 9 lakh simulated payments.

**DR10. Admit cards are created set-based, rendered per card, idempotently.** On AllocationCompleted
three SQL statements withdraw, supersede and create PENDING cards (numbered into chunks of 200) in one
transaction; then one job per chunk is enqueued with a deterministic id (`{batchId}-{chunkNo}`; BullMQ
forbids `:`). Rendering a card: render, upload to `admit-cards/{applicantId}/v{version}.pdf`
(deterministic, so a retry overwrites), then a conditional `UPDATE ... WHERE status = 'PENDING' AND
version = n`; only the winner emits AdmitCardIssued. A partial unique index allows at most one
PENDING/GENERATED card per candidate, so even a bug cannot create two valid cards. *Alternative:*
claiming cards with `SELECT ... FOR UPDATE SKIP LOCKED` to avoid ever rendering a card twice; not
needed, since double rendering is rare (only after a stalled job) and harmless.

**DR11. Urgent cards get a dedicated queue with a reserved consumer.** Every admit-card worker process
runs one consumer on `admit-cards.urgent` next to its bulk consumers. With a single queue and BullMQ
priorities, an urgent job is picked first but still waits for a slot to free up, i.e. up to a whole
chunk; the reserved slot starts it at once. Measured: see Scenario 5 in docs/operations.md.

**DR12. Status read model in Redis, written with compare-and-set.** One hash per candidate with the
card version and a status rank; a small Lua script only accepts newer versions or later states, so
writes arriving out of order (a slow worker finishing v1 after the photo change created v2) can never
show a stale card. Reads fall back to Postgres on a miss and refill the cache; `POST
/internal/admit-cards/rebuild-status-cache` rebuilds it from `admit_cards`. Batch progress is one GROUP BY
cached for 2 seconds. Downloads are presigned MinIO URLs (5 minutes), signed for the browser's host.

**DR13. QR codes are signed, validity is looked up.** The QR URL carries card id, version and a
truncated HMAC-SHA256 (128 bits). The signature stops forgery without a database hit; the status
check makes replaced cards invalid immediately. *Alternative:* a fully self-contained signed QR
(validity in the code itself); rejected because a printed card could then never be invalidated.

**DR14. Fault injection through the Docker socket.** Scenario 4 must really kill a worker. The
`scenarios` and `tests` containers mount `/var/run/docker.sock` and call the Docker Engine API
(list, SIGKILL, start) with plain HTTP (`scenarios/src/docker.ts`). It is used for fault injection
only, never to read or change system state. Mounting the socket gives those containers root-equivalent
access to the host's Docker, which is acceptable for local test tooling and must never be done in production.

## 6. Scenario status

| # | Scenario | Status | Test | Runner |
|---|----------|--------|------|--------|
| 1 | Gateway timeout, duplicate and late callbacks | Passes | `services/payments/test/payments.test.ts`, `scenarios/test/scenario1.test.ts` | `run 1` |
| 2 | Allocation for 9 lakh, no overfill, accessibility met, re-run identical | Passes (small and full scale) | `services/allocation/test/algorithm.test.ts`, `services/allocation/test/allocation-run.test.ts`, `scenarios/test/scenario2.test.ts` | `run 2 [--scale full]` |
| 3 | Centre cancelled three days before | Not started (the supersede/withdraw logic it needs is in place and tested) | | |
| 4 | Admit cards for 9 lakh, worker killed halfway, no gaps or duplicates | Passes (20,000 and 3,000; 9 lakh extrapolated, see operations) | `services/allocation/test/admit-cards.test.ts`, `scenarios/test/admit-card-scenarios.test.ts` | `run 4` |
| 5 | Photo change regenerates one card ahead of the bulk run | Passes | same | `run 5` |
| 6 | Thousands of status requests during generation | Passes | same | `run 6` |
| 7-18 | | Not started | | |

## 7. Known bugs and limitations

- No authentication yet: `GET /applications/:id` and `GET /fees/:applicantId` are open to anyone
  who knows the applicant's UUID (invariant 10 is not met yet).
- Gateway callbacks start a new trace: the gateway does not echo our trace ID, so a payment's trace
  is linked to the callback through the merchant order id, not through one trace ID.
- A capture whose amount differs from the order, or for an unknown order, is logged as an error
  for manual review and not settled automatically.
- Fee state changes are not kept as a history table yet (orders, refunds and raw callbacks are).
- One unexplained test failure (5 Dec): a single full-suite run failed right after the platform
  was recreated, and which test failed was not captured. It did not reproduce in 18 later runs,
  including 10 consecutive runs with `docker compose down`/`up` before runs 1 and 6. Possibly a
  timing issue in the end-to-end tests while workers were still starting; watching for it.
- Admit card endpoints have no authentication yet: anyone with a candidate's id can get their
  card's download link (invariant 10 not met yet). Ids are random UUIDs, which limits guessing but is not access control.
- /verify reads Postgres directly (one primary-key lookup). It is not yet served from a read model
  that survives the allocation database being down.
- A chunk whose cards keep failing ends in the DLQ after 5 attempts; the sweeper cannot re-add it
  while the failed job is kept (same job id). The cards stay PENDING with last_error and are visible
  as `failed`; re-driving them is a manual step today.
- Batch progress rate is computed from first to last generated card, so it understates speed right
  after a worker restart and assumes the test clock is not moved during generation.
- Every allocation run stores a full copy of the seats (9 lakh rows per run); old runs are not
  pruned yet.
- Invariant 3 ("every eligible candidate holds a seat") is checked against the active run's own
  snapshot: its seat rows must equal the eligible count it read, each for a different, still
  eligible candidate. (A first version used fee-settled timestamps to decide who was in the
  snapshot; at full scale it silently skipped candidates whose timestamps came from a moved test
  clock, so it was replaced.) Candidates who become eligible after a run are reported as waiting
  for the next run; there is no incremental allocation yet.

## 8. Use of AI and how its output was checked

To come.
