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
`allocation-worker` (FeeSettled consumer, allocation runs). Each is a separate process from the same image.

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

## 6. Scenario status

| # | Scenario | Status | Test | Runner |
|---|----------|--------|------|--------|
| 1 | Gateway timeout, duplicate and late callbacks | Passes | `services/payments/test/payments.test.ts`, `scenarios/test/scenario1.test.ts` | `run 1` |
| 2 | Allocation for 9 lakh, no overfill, accessibility met, re-run identical | Passes (small and full scale) | `services/allocation/test/algorithm.test.ts`, `services/allocation/test/allocation-run.test.ts`, `scenarios/test/scenario2.test.ts` | `run 2 [--scale full]` |
| 3-18 | | Not started | | |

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
