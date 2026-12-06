# ParikshaHub: Solution document

Walkthrough video: https://www.loom.com/share/df74dbb69aa544ad9c1fbde39a739c56 (2:58; two short silent waits trimmed)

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

### Scanning and scoring (Scanning agency, Subject experts, invariants 4-6, scenarios 7, 10, 11)

- R17. Every scanned sheet is stored exactly once however often, however partially, and from however
  many hubs it is uploaded; an interrupted upload resumes without re-sending what arrived.
- R18. A barcode seen again with different content is never silently accepted or dropped: both copies
  are kept and a person decides.
- R19. Sheets the machine cannot read, or whose image is broken, are never lost and never scored
  automatically; they wait for a person, and a broken image does not hold up anything else.
- R20. Marks are exact (+1, -0.25, 0, dropped = +1 for all, any of several correct answers) and each
  mark records the sheet, image and key version it came from.
- R21. A revised key re-scores every sheet of the shift, recomputes normalisation, keeps the old
  marks as history, and lets each candidate see exactly why their marks changed.
- R22. A crash during re-scoring neither double-counts nor skips a sheet, and the process completes.

### Results (Board chairman, IT cell, Candidate helpdesk, invariants 6, 7, 10, scenario 12)

- R23. A result is published only from a normalisation version that is final in every respect (every
  key FINAL and latest, no sheet in review, unignested or corrupt, every scorable sheet covered).
- R24. It goes live at the exact announced minute for everyone at once; nobody can see it earlier,
  whatever the client does.
- R25. 20 lakh lookups in the first hour must be served even if scoring is down.
- R26. A published result is never changed in place: each correction is a numbered revision with a
  reason, older revisions are kept, and a candidate whose result changed can see what and why.
- R27. A lookup returns only the requester's own result and reveals nothing about anyone else.

### Notifications (Board chairman, IT cell, recruiting departments, invariant 9, scenarios 13, 14, 16)

- R28 When a result revision goes live, every candidate is notified, within 30 minutes for 9 lakh.
- R29 At most one notification per candidate, per revision, per channel (invariant 9), enforced by a unique key, under retries and concurrent workers.
- R30 Never exceed the SMS vendor's 100 messages/second, however many workers run; extra work waits (back-pressure).
- R31 The SMS vendor silently drops about 2%. A missing receipt never causes an SMS resend (a resend could deliver twice); those candidates are reached by WhatsApp. Candidates reached on no channel are reported.
- R32 Each of the 40 recruiting departments receives every revision of its selections by a signed webhook, exactly once and in order, even after a day of downtime.
- R33 A corrupt answer sheet raises an alert the scanning operator sees, logged at error level with the trace ID, without blocking other sheets.

### Roles and access (invariant 10)

| Role | Why it exists (from the brief) | May do |
|------|-------------------------------|--------|
| CANDIDATE | applicants pay, get cards, see results | read **only their own** application, seat, fee, admit card, marks explanation; pay their own fee; replace their own photo |
| CONTROLLER | the controller of examinations / board admin | start allocation runs, see admit card progress, schedule publication and revisions, move the demo clock, see every service's invariant checks |
| FINANCE | "Finance" owns fees and refunds | see fees, refunds and the invariant 1 check; run reconciliation / refund passes |
| SUBJECT_EXPERT | "Subject experts" publish keys | publish answer key versions; see re-scoring processes, normalisation, marks explanations |
| SCANNING_OPERATOR | the scanning agency's hubs | create batches, upload sheets (hubs as machine clients use the internal token), see batches, missing sheets and the review queue |
| HELPDESK | "Candidate helpdesk" calls | find a candidate by roll number, see fee, admit card status (not the card), marks explanation; **never the photo or the answer sheet** |
| DEPARTMENT | "Recruiting departments" | see published result revisions; receive signed selection webhooks per revision (DR30) |

Enforced on the server, on every route, by shared middleware: `allow(...roles)` and, for routes that
take an applicant id, `ownApplicantOnly`, which answers 404 (not 403) for someone else's id so a
candidate cannot even learn that another id exists. Machine clients (scenario runner, simulators,
workers) use the internal token, which every service accepts as role INTERNAL; the web proxy
strips it from browser requests. Public without login: submitting an application, the QR `/verify`
page, result lookup (roll number + date of birth, rate limited), published answer keys, health.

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
| When must scoring wait for sheets in human review? (Scenario 8) | Scoring and re-scoring never wait: REVIEW sheets are simply not scorable yet. Normalisation runs over every scorable sheet once each shift is fully scored against its latest key, and records how many sheets were still in review (`review_pending`). **Publishing results** (later) must wait until `review_pending = 0` and every key is FINAL, because one unscored candidate changes shift means and SDs. So: provisional normalisation is fine to preview, final publication is blocked. |
| A sheet for a candidate not on the roster | REVIEW ("candidate not on the roster"), never scored automatically. It may be a wrong barcode, a candidate moved by a late re-allocation, or fraud. |
| Same barcode, different content | Keep the first stored sheet, store the second image too, record a conflict for a person; batch status shows it as a conflict. Never replace silently. |
| Bytes that do not match the manifest hash | Rejected (422) without storing anything: the file was damaged in transit and the hub uploads it again. Different from a *corrupt scan* (the hub's own file is broken, hash matches): that one is stored, marked CORRUPT, and someone is told. |
| SD for normalisation: population or sample? Rounding? Over whom? | **Confirmed by Algohire (Prasanth K.) by email, 5 Dec 2026:** "1. Use the population standard deviation for both the shift and the overall figures, taken across candidates who appeared and were scored. 2. Round half away from zero. Keep full precision through the calculation and round only the final normalised mark to 2 decimal places." The implementation matches (DR18): population SD (divide by n) for each shift and overall; inputs are only SCORABLE sheets scored against the current key with no open barcode conflict (absent candidates have no sheet; REVIEW, CORRUPT, not-yet-ingested and conflicting sheets are excluded); no intermediate value is rounded; the final mark is rounded half away from zero, so -2.345 becomes -2.35. |
| What if a shift's SD is 0? | Its candidates get the overall mean (the formula would divide by zero). Practically impossible with 150 questions, but defined. |
| How does a candidate with several correct answers to one question score? | Marking any one accepted option is correct (+1). Marking two options is not possible in our data (one character per question); a real OMR would report it as invalid and the sheet would go to review. |
| "Live at the exact minute, for everyone at once" vs caches, many API instances and clock skew | The decision is made per request on the server, with the shared controllable clock: the read model's pointer carries each revision's minute, written well before it. No job has to fire at the minute, so nothing can be late or partial. |
| How does a candidate prove who they are on result day? | Roll number + date of birth (both on the admit card), checked server-side; a wrong date of birth and an unknown roll number get the same answer. Proper logins come later; this is the usual result-site practice and keeps the hot path to one Redis read. Guessing is rate limited per IP and per roll number (DR26). |
| Merit tie-break after date of birth | The brief stops at date of birth. Roll number ascending as a last, deterministic tie-break (every candidate gets a unique rank). |
| Is "earlier date of birth" the older candidate? | Yes: an earlier date ranks higher. |
| Can a correction go live immediately? | Yes (default `liveFrom = now`), or at a later announced minute; never before the previous revision. |
| What if scoring is down at the announced minute? | Nothing happens at the minute that needs scoring: the revision was built and loaded when it was scheduled. Scheduling itself needs scoring (to confirm readiness). |
| 9 lakh notifications in 30 minutes vs SMS at 100/s | 9 lakh in 30 min needs 500/s; SMS alone at 100/s takes 2.5 h. Split by channel (DR29): 13% SMS at 80/s (1,17,000 in 24.4 min) and 87% WhatsApp at 500/s (7,83,000 in 26.1 min). Both finish inside 30 min with ~4-5 min left for fallbacks. Costs about 2.9x all-SMS (see operations.md). |
| SMS accepted but no receipt: resend? | No. The vendor drops silently, so "no receipt" may also mean "delivered, receipt lost"; a resend risks a duplicate. After 2 minutes (controllable clock) the SMS is PRESUMED_DROPPED and the candidate gets WhatsApp instead. WhatsApp receipts are late, so it waits 10 minutes; a WhatsApp-first candidate with no receipt then gets SMS; a candidate with no receipt on both is reported unreached. |
| Which selections does a department get? | The brief gives 3,200 posts across 40 departments but no allocation rule. Simplification (DR30): the top 3,200/9,00,000 of the merit list (at least 40) are dealt to DEPT-01..DEPT-40 round-robin in rank order. Every revision is sent, with `changedSincePrevious`. |
| A centre cancels three days before the exam (Scenario 3): re-run the allocation? | No. A full re-run on the changed data re-orders everyone, so thousands of candidates far from that centre would get new seats and new cards three days before the exam, which is exactly "disturbing anyone else". A cancellation is an incremental, deterministic derivation (DR31): the affected candidates, in the allocation's own order, into seats that are still free; everyone else keeps their exact seat. Re-deriving from the same previous run and the same cancellation gives the identical result (checked by `POST /internal/allocation/cancellations/:id/rederive`). |
| A moved candidate needs a ground-floor seat, but every ground-floor seat is taken | Ground-floor seats are numbers 1..N and the allocation hands them out in order, so in a busy centre they are taken, mostly by candidates who do not need them. Leaving the candidate without a seat breaks a hard constraint; a full re-run breaks "nobody else". Decision: the holder of the highest-numbered ground-floor seat who does not need it moves to the next free seat in the SAME centre and shift (only the seat number changes), gets a new card and a notice. In Scenario 3 at 20,000 candidates this touched 18 people for 848 moved. |
| Moved candidates: keep their shift? | Yes when possible: inside each district the candidate's own shift is tried first, so their exam date and time do not change; another shift only if that shift is full there. |
| Who owns objections, who owns their money? | Scoring owns objections and decisions (they are about key versions, questions and the roster's shifts); payments owns the ₹100 and its refund, reusing the exam fee design: a fee with purpose OBJECTION and reference `{keyVersionId}:{question}`, unique per (applicant, purpose, reference), the same pay flow, callback idempotency and reconciliation. They talk only through events (ObjectionFiled, ObjectionPaid, ObjectionDecided). |
| When may the expert decide, and can a decision change? | Only after the objection window closes (deadline on the provisional key, shared clock; default 3 days), so every objection on a question is judged together. Decisions are final: the same decision again is a harmless repeat, a different one is refused. The decision applies to every objection on that question, paid or not; only paid ones are refunded. |
| A payment completes after its question was already upheld (late callback) | Refunded when it settles: payments keeps its own copy of every decision, and settling an objection fee checks it in the same transaction. Rejected questions are never refunded. |
| Objection payment vs exam fee events | A separate event, ObjectionPaid, not FeeSettled: allocation's FeeSettled consumer means "exam fee paid, make the applicant eligible", and an objection must never be mistaken for that. |
| Accessibility that cannot be met anywhere | The whole run fails with a report listing who could not be placed and why. An operator must add capacity (e.g. ground-floor seats) and re-run. |

## 3. Architecture diagram

```mermaid
flowchart TB
  user["Browser"] --> web["web: nginx + React UI<br/>one origin, /api/service/..."]

  subgraph services["Services: Express APIs, each owns its own PostgreSQL database"]
    direction LR
    payments[("payments<br/>payments_db")]
    allocation[("allocation<br/>allocation_db")]
    scoring[("scoring<br/>scoring_db")]
    results[("results<br/>results_db")]
    identity[("identity<br/>identity_db")]
    notifications[("notifications<br/>notifications_db")]
  end
  web --> services

  subgraph redis["Redis"]
    direction LR
    bus["BullMQ: service.events queues,<br/>work queues, dead-letter queues"]
    rm["read models, rate limits,<br/>shared test clock"]
  end
  services -.->|"outbox relay: events written in the same transaction"| bus

  subgraph workers["Workers: separate processes, each scales on its own"]
    direction LR
    pw["payments-worker"]
    aw["allocation-worker"]
    acw["admit-card-worker x2"]
    sw["scoring-worker x2"]
    rw["results-worker"]
    nw["notifications-worker x2"]
  end
  bus --> workers

  minio[("MinIO object storage<br/>answer-sheets, admit-cards, photos,<br/>normalisation-snapshots, results-archive")]
  workers --> minio

  subgraph sims["Simulators, with fault switches"]
    direction LR
    gw["payment-gateway"]
    hub["scanning-hub"]
    sms["sms-vendor"]
    wa["whatsapp-vendor"]
    dept["department-sim, 40 departments"]
  end
  gw <-->|"orders, signed callbacks, refunds"| payments
  hub -->|"batch uploads"| scoring
  nw -->|"send, signed receipts back"| sms & wa
  nw -->|"signed webhooks"| dept
  results --- rm
```

How it flows: the browser talks to one origin; nginx serves the React UI and proxies `/api/<service>/`
to the six services. Each service owns its PostgreSQL database (its own database and login; no service
can open another's) and never reads another service's data. When a service changes its state it writes
the event to its own outbox table in the same transaction; a relay publishes it to BullMQ on Redis, onto
`<service>.events` queues for each subscriber, and idempotent consumers in the workers apply it (DR1, DR2).
Bulk and slow work (allocation runs, admit cards, ingestion, re-scoring, normalisation, notifications) runs
in workers that scale and fail on their own; files live in MinIO, read models in Redis. The simulators
stand in for the outside world, each with fault switches.

## 4. Service and worker boundaries

| Service | Owns | Why |
|---------|------|-----|
| allocation | applications (preferences, accessibility, application time) | these are exactly the inputs to seat allocation |
| payments | fees, gateway orders, refunds, raw callbacks | money has its own consistency rules and audit needs |
| scoring | sheets, scan batches, answer key versions, scores, re-scoring processes, normalisation, objections and decisions | a revised key re-scores sheets and recomputes normalisation together; its own consistency rules |
| results | publications, revisions, merit rows, the result-day read model | result day is read-heavy and spiky and must keep working while scoring is down |
| identity | users, password hashes, roles | one place to sign tokens; every other service only verifies them (DR27) |
| notifications | candidate notifications, vendor receipts, department deliveries, alerts | slow, external, rate-limited sending must never slow lookups or scoring (DR29, DR30) |

Workers: `payments-worker` (ApplicationSubmitted consumer, reconciliation, refunds),
`allocation-worker` (FeeSettled and AllocationCompleted consumers, allocation runs), `admit-card-worker`
(renders PDFs; 2 copies by default), `scoring-worker` (roster, ingestion, re-scoring, normalisation;
2 copies by default). Each is a separate process from the same image.

Notifications is its own service (own database, own workers) because sending is slow, external and
rate-limited: 9 lakh messages over ~25 minutes, receipts arriving for minutes after, departments that
may be down for days. None of that may slow result lookups or scoring. It learns about revisions only
from ResultPublished (and reads the revision's archived file, checksum checked), and about alerts from
AlertRaised. `notifications-worker` runs 2 copies; the vendor limits are global, so more copies never
send faster.

Results is a fourth service because result day is a different system: 20 lakh lookups in the first
hour (a read-only, cache-friendly, spiky load) must keep working when scoring, which is write-heavy and
busy with re-scoring, is down or redeploying. It owns publications, revisions, merit ranks and the
read model, and learns candidates and marks from events and a snapshot file. Scaling it is "more
stateless API containers + Redis", independent of every other service.

Scoring owns sheets, keys, scores and normalisation: they change together (a revised key re-scores
sheets and recomputes normalisation) and have their own consistency rules. It learns the roster from
allocation's SeatsAssigned events, never from allocation's database.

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

**DR15. Scoring's roster comes from batched SeatsAssigned events.** Allocation writes the run's
seats as ~1,000-seat events in the same transaction that activates the run. Scoring keeps each run's
roster separately and treats the latest complete run as current. *Alternatives:* calling allocation's
API at ingestion time (couples scoring's availability to allocation's, during the nightly upload
peak); a roster file in object storage referenced by one event (cheaper at 9 lakh, but two systems to
keep consistent). Events were the simplest that satisfies "no service reads another's database".

**DR16. Sheets: barcode is the identity, content hash decides duplicate vs conflict.** Unique sheet id;
`INSERT ... ON CONFLICT DO NOTHING`; the stored hash decides: same = duplicate, different = conflict
row for a person. Manifests make batches idempotent and resumable ("which are missing?"). Images are
content-addressed in MinIO, so re-uploads overwrite identical bytes.

**DR17. Re-scoring is a process manager over events, with completion by counts.** Each key version
starts a process (RESCORING -> NORMALISING -> DONE / FAILED / SUPERSEDED). The steps are handed over by
events written in the same transaction as each state change (KeyRevised, ShiftRescored,
NormalisationCompleted); bulk work runs as jobs. Chunks are fixed ranges of 1,024 hash buckets (64
chunks), so a sheet that arrives late still falls into a chunk deterministically, and a sweeper
scores stragglers. "Done" is decided by counting scorable sheets against scores for the key, never by
timers. Each chunk is one transaction with `ON CONFLICT (sheet, key) DO NOTHING`: a crash rolls it
back, a retry or duplicate writes nothing twice.

**DR18. Integer quarter-marks; normalisation in floating point, rounded once (confirmed by Algohire (Prasanth K.) by email, 5 Dec 2026).**
Marks are stored as quarters (+4/-1/0), so they are exact. *Who counts:* candidates who appeared and
were scored: the normalisation query (`services/scoring/src/process.ts`, `runNormalisation`) takes
only sheets with status SCORABLE scored against each shift's current key, and skips any sheet with an
open barcode conflict. Absent candidates have no sheet; REVIEW (unreadable, not on the roster,
malformed), CORRUPT and not-yet-ingested sheets are never SCORABLE. *How:* the population SD (divide by
n) for each shift and for all of them together (`meanAndPopulationSd` in
`services/scoring/src/normalise.ts`). Means, SDs and the scaled value stay in double precision, summed
in a fixed order (by shift, then applicant id) so the result is reproducible; only the final normalised
mark is rounded, to hundredths, half away from zero (`toHundredthsHalfAwayFromZero`: -2.345 -> -2.35,
2.345 -> 2.35), and stored as integer hundredths. The rounding adds 1e-9 on the hundredths scale so a
value that is exactly .xx5 in decimal but stored as .xx4999... in binary still rounds away from zero;
it can only change a value within 1e-11 of a rounding boundary. A shift with SD 0 gets the overall mean.
The scenario runner's independent implementation (`recomputeNormalisation` in
`scenarios/src/scenarios/scoring-common.ts`) follows the same rules and reproduces every stored value
exactly; `services/scoring/test/normalise.test.ts` checks both against hand-calculated examples with
negative marks and an exact .xx5 (and shows that rounding the means and SDs first would give 10.59
instead of 10.67).

**DR19. Normalisation is serialised and re-checked under its lock.** Two workers could otherwise both
see a process waiting and write two identical versions (this happened; found by the Scenario 10 run,
fixed by re-reading the process state after taking the advisory lock, and covered by a test with two
racing normalisation jobs).

**DR20. Normalisation marks reach results as a snapshot file referenced by an event.** One gzipped
NDJSON file per version in object storage (sha256 in the event), imported by one transaction. Atomic,
replayable, cheap at 9 lakh rows; batched events would need re-assembly and completeness tracking.

**DR21. Merit order.** Normalised marks desc, wrong answers asc, date of birth asc (older first), roll
number asc. Ranks are positions 1..N (no shared ranks, because the roll number makes the order total).

**DR22. The switch is one pointer key, the minute is decided per request.** Each revision is built
ahead of time into its own Redis hash (`results:rev:{id}`), then the pointer `{current, previous}` is
written with each revision's minute. A lookup serves `current` if now >= its minute, else `previous`,
else "not published". Changing what everyone sees is one SET; going live needs no action at all.
The database holds the same facts, so a lookup that cannot reach Redis gives the same answer.

**DR23. Result-day identity: roll number + date of birth.** See the conflicts table. POST body (not
URL), identical 404 for wrong date of birth and unknown roll number.

**DR24. Published rows are immutable, verifiably.** A database trigger refuses UPDATE and DELETE on
result rows; each revision stores the sha256 of its rows and an archive copy in object storage. The
invariant check recomputes the checksum, and the archive can restore the rows if they are deleted.

**DR25. The read model heals itself.** The results worker compares Redis with the database every
5 seconds and reloads whatever is missing, pointer last. Wiping Redis costs a few seconds of database
fallback, not an outage.

**DR26. Result lookups are rate limited in Redis, per IP and per roll number.** 120 lookups per IP
per minute (generous: colleges and cyber cafes share IPs) and 10 failed lookups per roll number per 15
minutes (what actually stops guessing a date of birth, from any number of IPs). Counters live in
Redis so they hold across all results containers. 429 with Retry-After. Trade-off: someone who knows a
roll number can lock its owner out for 15 minutes by failing on purpose; accepted over guessable dates
of birth. If Redis is down, lookups are allowed (served from the database). Trusted tooling (the
scenario runner, the load test) sends the internal token and is exempt.

**DR27. Authentication: a small identity service issuing 15-minute JWTs; every service verifies.**
Identity owns users (bcrypt hashes, cost 10) and signs HS256 tokens with role, applicant id and
department; shared middleware verifies them in every service and authorises per route. No refresh
tokens (log in again after 15 minutes; a stolen token is short-lived). Wrong username and wrong
password take the same time and get the same answer; 10 failures per username per 15 minutes lock
the login. *Trade-offs:* one shared secret (HS256) means any service could mint tokens; production
would sign with a private key (RS256) and give services only the public key. Tokens cannot be
revoked before they expire (acceptable at 15 minutes).

**DR28. The web UI talks to services through one nginx origin, re-resolving names.** `/api/<service>/`
is proxied, so the browser needs no CORS and never sees internal addresses. nginx resolves service
names through Docker's DNS at request time: resolving them once at start-up sent requests to the
wrong containers after the scenarios restarted containers and their IPs changed (found while testing).

**DR29. Notifications are split across channels by a fixed share, under global rate limits.**
*Numbers.* 9,00,000 candidates in 30 minutes is 500/s. SMS takes 100/s: 9 lakh by SMS alone is
9,000 s = 2.5 h. WhatsApp (simulated as reliable, 2,000/s capacity, late receipts) is limited here to
500/s. So each candidate gets one primary channel, chosen by a hash of their id (stable across
retries): 13% SMS, 87% WhatsApp.
SMS 1,17,000 at 80/s = 1,462 s = 24.4 min; WhatsApp 7,83,000 at 500/s = 1,566 s = 26.1 min.
Fallbacks: about 2% of SMS (2,340) are dropped and go to WhatsApp 2 minutes after sending, which adds
seconds to the WhatsApp queue. Everyone is reached within ~28 minutes.
*Why 80/s and not 100/s.* The limiter is BullMQ's (in Redis, shared by every worker copy). At
9 per 100 ms (90/s), network jitter bunched requests, and the vendor's sliding one-second window
answered 429 about 1% of the time (35 of 3,065 in a Scenario 13 run). A 429 is still safe (the job
retries with back-off; the idempotency key prevents a double send), but the brief asks for the limit
never to be exceeded, so the limiter keeps 20% headroom.
*Trade-offs.* WhatsApp costs more per message (operations.md: about Rs 6.6 lakh per publication against
Rs 2.25 lakh for all-SMS, with assumed prices). Candidates without WhatsApp need SMS: in production the
split would come from known channel preferences, not a hash. Phone numbers are not modelled: vendors are
addressed with a pseudo-recipient per roll number, so the repository holds no personal data.

**DR30. Department webhooks: one outbox row per department per revision, delivered strictly in order.**
`department_deliveries` holds one row per department and revision, created in the same transaction as
the candidate notifications. The dispatcher only ever tries the *oldest pending* row of each
department, so revision n+1 never overtakes revision n. Back-off doubles from 30 s up to 1 hour between
attempts (controllable clock), for up to 3 days; then the delivery is FAILED and a controller alert is
raised. Each attempt is signed afresh: HMAC-SHA256 with a per-department secret over
`timestamp.body`, with the revision number and delivery id in headers (verification steps in
events.md). The receiver ignores a revision it already has, so a retry after a lost response is
harmless. *Trade-offs:* one department being down never delays the others, but a department that stays
down blocks its own later revisions (on purpose: in-order delivery). Departments are told every
revision, even unchanged ones (`changedSincePrevious: false`), so silence never means "unchanged".

**DR31. A centre cancellation is a new run derived from the active one.** The controller cancels a
centre (all shifts, or one) with a reason; a job on the allocation runs queue (same advisory lock as
runs, priority URGENT) reads the active run's seats and runs a pure function, `relocate()`: the
affected candidates in the allocation's own order (scribe, ground floor, others; application time;
applicant id), each to their own district preferences then the fixed fallback order, own shift first,
the centre/shift with the most free seats of the kind needed, the next free seat number; never over
capacity, needs always met (with the ground-floor renumbering above). If anyone cannot be placed,
nothing changes and the cancellation is FAILED with a report. Otherwise one transaction copies every
unaffected seat unchanged into a new run (`kind = CANCELLATION`, `derived_from_run_id`), adds the new
seats, validates (capacity, ground floor, scribes, nobody left at the cancelled centre), marks the
centre/shifts cancelled (a later full run skips them), records each move in `seat_moves`, makes the run
ACTIVE, and writes AllocationCompleted, SeatsAssigned (scoring's roster) and CandidatesMoved
(notifications). The previous run stays as history. *Cards:* the AllocationCompleted consumer sees a
CANCELLATION run, ends the moved candidates' cards with the move's reason (shown by the QR check) and
puts each new card on the **urgent queue**, not in a bulk batch: a few hundred cards must not wait
behind a 9-lakh bulk run three days before the exam, and the urgent queue already has a reserved
consumer in every card worker (DR used by Scenario 5). *Trade-off:* the moved candidates do not get
the seat a full re-run would have given them (the free seats left are what they get), and in a nearly
full system they may end up outside their preferences, which the summary reports.

**DR32. Objection refunds are exactly-once by construction.** An upheld objection's refund is a row in
`refunds` with kind OBJECTION_UPHELD; a partial unique index allows one per fee, and the existing unique
gateway transaction id allows one per charge, so the decision consumer, a repeated decision event and a
late capture can all try to create it and only one row exists. The refund worker sends it with the
refund id as the gateway's idempotency key and records REFUNDED in the same transaction; a worker killed
after the gateway refunded but before committing leaves the row REQUESTED, and the retry gets the
same refund back from the gateway (tested, and in Scenario 9 a real container kill). The worker drains
the backlog in batches of 50 (up to 5,000 per scheduled job). Invariant 1's checks now also say: every
paid objection on an upheld question has exactly one refund, none on a rejected one, and the kept
payment is refunded only for an upheld objection. The gateway simulator's ledger, grouped per payable
item (customer reference `{applicantId}/{reference}` for objections), is checked independently.

**DR33. Invariants 2, 3 and 4 are also tested with random action sequences (fast-check).** Allocation:
random sequences of applications becoming eligible, full runs, re-runs, centre cancellations (whole
centre or one shift) and photo updates, on tight capacities, against the real database code; after
every action the service's own invariant checks must pass, a re-run on unchanged data must give the
identical hashes, and a cancellation must leave every unaffected seat exactly as it was. Scoring intake:
random sequences of batch creation (and re-creation), uploads, re-uploads, three-way concurrent uploads,
same barcode with different content, ingestion retries (also concurrent) and scoring runs (twice at
once), against the real code, Postgres and MinIO; afterwards every uploaded sheet is stored exactly once
with its image, none lost, none scored twice for a key, every conflict flagged and the first copy kept.
Seeds are fixed and printed (`PROPERTY_SEED`); the suite runs 12 and 10 sequences, and
`PROPERTY_RUNS=500` runs more.

**DR34. Applications come from seed data and the scenario runner, not from an application form.**
Applications come from seed data and the scenario runner (CandidatesRegistered), not from an application
form. The brief says it judges the core, not the screens, so time went to fees, allocation, scoring and
results. The API to submit an application exists and is tested (`POST /applications`, with an
idempotency key); only the screen for it was not built. Demo candidates are created by `demo-seed`, and
bulk candidates by the dev generator (DR9).

**DR35. Re-running allocation after new candidates become eligible.**
*What the code does.* A run recomputes everyone from scratch: `executeRun` reads every ELIGIBLE
applicant and calls `allocate()`, which places candidates in a fixed order (tier: scribe, ground floor,
others; then application time; then applicant id) and numbers seats in that order. Re-running on
unchanged data gives an identical result. Adding a newly eligible candidate can move candidates placed
after them in that order. Measured with the real `allocate()` (20,000 applicants, 27,000 seats, one
candidate added): 0 moved if the new candidate applied last; 6 changed centre or shift if they applied
early (paying late does not change the application time) or need a ground-floor seat. Only candidates
whose seat changed get a new admit card (DR10).
*Intended operation.* Allocation runs once, after the fee window closes. Changes after admit cards are
issued go through targeted relocation (DR31), which never moves anyone who does not need to move.
*Known gap: payment is still accepted after allocation.* The code has no fee deadline and no
application window: a candidate can pay at any time, including after an allocation run, and then
becomes ELIGIBLE without a seat. The allocation invariant check reports such candidates as waiting for
the next run, and the controller can start a new run at any time. So "the fee window closes before
allocation" is an operating rule today, not something the system enforces.
*Not built.* A fee/application deadline on the shared clock; incremental placement of late-eligible
candidates into free seats (DR31's approach could be reused). No test yet covers adding one candidate
and checking who else moves.

## 6. Scenario status

Full run: 14/14 scenarios, 680/680 checks, seed 42, 3000 applicants – see [docs/run-all-output.txt](run-all-output.txt)
(`docker compose run --rm scenarios run all --seed 42 --applicants 3000`). Check counts below are from that run.

| # | Scenario | Status | Test | Runner |
|---|----------|--------|------|--------|
| 1 | Gateway timeout, duplicate and late callbacks | PASS – 55/55 | `services/payments/test/payments.test.ts`, `scenarios/test/scenario1.test.ts` | `run 1` |
| 2 | Allocation for 9 lakh, no overfill, accessibility met, re-run identical | PASS – 47/47 (also run at full scale, 9 lakh) | `services/allocation/test/algorithm.test.ts`, `allocation-run.test.ts`, `allocation.property.test.ts`, `scenarios/test/scenario2.test.ts` | `run 2 [--scale full]` |
| 3 | Centre cancelled three days before | PASS – 47/47 (also at 20,000 candidates: 848 moved + 18 renumbered, cards urgent while the bulk run was at 40%, each notified once, re-derivation identical) | `services/allocation/test/relocate.test.ts`, `cancellation.test.ts`, `services/notifications/test/notifications.test.ts` | `run 3` |
| 4 | Admit cards for 9 lakh, worker killed halfway, no gaps or duplicates | PASS – 51/51 (9 lakh extrapolated, see operations) | `services/allocation/test/admit-cards.test.ts`, `scenarios/test/admit-card-scenarios.test.ts` | `run 4` |
| 5 | Photo change regenerates one card ahead of the bulk run | PASS – 51/51 | same | `run 5` |
| 6 | Thousands of status requests during generation | PASS – 49/49 | same | `run 6` |
| 7 | Hub upload breaks and resumes; same batch uploaded twice (also concurrently) | PASS – 55/55 | `services/scoring/test/scan.test.ts`, `intake.property.test.ts`, `scenarios/test/scoring-scenarios.test.ts` | `run 7` |
| 8 | 3,000 unreadable sheets to human review | Partial. Built: an unreadable sheet (or one not on the roster, or with malformed responses) is stored as REVIEW with a reason and a `scoring.review` job, is never scored or lost, and is listed on the scanning operator's page; scoring and normalisation do not wait for it, and publication readiness is blocked while any remain (decision in §2). Not built: a person resolving a review (correcting and scoring the sheet), a consumer for the `scoring.review` queue, and a runner scenario with 3,000 unreadable sheets (Scenario 7 includes about 1% unreadable sheets). | `scan.test.ts`; `services/results/test/publish.test.ts` (publication refused while review sheets remain) | (part of 7) |
| 9 | Objections paid and refunded | PASS – 48/48 (also at 12,000 objections: every success callback twice, 10% of second copies late, payments worker killed mid-refund; upheld refunded exactly once, rejected never, gateway ledger agrees) | `services/payments/test/objections.test.ts`, `services/scoring/test/objections.test.ts` | `run 9` |
| 10 | Revised key: re-score, re-normalise, explain | PASS – 46/46 | `services/scoring/test/rescore.test.ts`, `rules.test.ts`, `normalise.test.ts`, `scoring-scenarios.test.ts` | `run 10` |
| 11 | Scoring worker crashes mid-re-score | PASS – 48/48 (real container kill at ~40-50% of re-scoring) | `rescore.test.ts`, `scoring-scenarios.test.ts` | `run 11` |
| 12 | Results live at the announced minute; lookups work with scoring stopped | PASS – 49/49 (real containers stopped) | `services/results/test/*.test.ts`, `scenarios/test/results-scenarios.test.ts` | `run 12` |
| 13 | 9 lakh notifications through a lossy, rate-limited SMS vendor | PASS – 48/48 (also at 20,000; 9 lakh extrapolated, not proven on a laptop: see operations) | `services/notifications/test/notifications.test.ts` | `run 13` |
| 14 | Corrected normalisation published as a revision; departments notified | Partial – department part done; corrected normalisation not done. The runner scenario passes (44/44): a department down for a simulated day receives every revision once, in order, signed. Not built: detecting and correcting one shift's normalisation and publishing that as the revision (the runner publishes revisions of the same normalisation). | `notifications.test.ts`, `publish.test.ts` | `run 14` |
| 15 | Attendance arrives late and out of order | Not built | | |
| 16 | Corrupt sheet image | PASS – 42/42 (parked as CORRUPT, DLQ, error log with trace ID, other sheets unaffected, alert shown to the scanning operator) | `scan.test.ts`, `notifications.test.ts` | `run 16` |
| 17 | One event type changes shape; old and new versions side by side | Not built (the rule is in events.md: a breaking change is a new version) | | |
| 18 | Merit list deleted and rebuilt from history | Not built (groundwork: archived revisions restore with a checksum check) | | |

`docker compose run --rm scenarios run all` runs 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14 and 16 in turn and prints a summary.

## 7. Known bugs and limitations

- The web UI has no automated tests; it was checked by hand (desktop and narrow widths, each demo role).
- The queue name `notifications.maintenance` is declared in `services/notifications/src/queues.ts` but not
  used: the notifications worker runs its receipt sweep and department dispatch on a timer instead.
- Scenarios 15, 17 and 18 are not built; 8 and 14 are partial (see §6).
- No fee deadline or application window: a candidate can still pay after an allocation run and then
  holds no seat until the next run, and a full re-run can move candidates placed after them (DR35).
  Allocating once after the fee window closes is an operating rule, not enforced. No test covers
  adding one candidate and checking who else moves.
- Notifications: if revision n+1's import finished before revision n's (not possible in normal use: revisions are minutes apart and imported one at a time), a department would receive n+1 first and then ignore n. The in-order guarantee assumes revisions are imported in order.
- Notifications: a vendor receipt is matched on idempotency key + message id and must be signed; a real vendor's receipt format and retry policy would need adapting.
- Postgres `max_connections` is raised to 300 in Compose: every service and worker copy keeps its own Prisma pool, and the default 100 ran out in Scenario 14. Production would put PgBouncer in front.

- Gateway callbacks start a new trace: the gateway does not echo our trace ID, so a payment's trace
  is linked to the callback through the merchant order id, not through one trace ID.
- A capture whose amount differs from the order, or for an unknown order, is logged as an error
  for manual review and not settled automatically.
- Fee state changes are not kept as a history table yet (orders, refunds and raw callbacks are).
- Found and fixed (5 Dec, evening): a full-suite run failed "applies a duplicate success callback once"
  with the fee still PENDING. Cause: the fee view read the fee and the callback counts in two separate
  queries, so when both callbacks were applied between the two reads it showed "2 callbacks processed"
  next to a stale status. The money was right; the view was inconsistent. Both are now read from one
  repeatable-read snapshot. This is very likely the earlier failure (5 Dec, morning) that did not
  reproduce in 18 runs and whose failing test was not captured.
- /verify reads Postgres directly (one primary-key lookup). It is not yet served from a read model
  that survives the allocation database being down.
- A chunk whose cards keep failing ends in the DLQ after 5 attempts; the sweeper cannot re-add it
  while the failed job is kept (same job id). The cards stay PENDING with last_error and are visible
  as `failed`; re-driving them is a manual step today.
- Batch progress rate is computed from first to last generated card, so it understates speed right
  after a worker restart and assumes the test clock is not moved during generation.
- Scoring trusts the hub's machine read (the "OMR" result) uploaded with each image; nothing reads
  the bubbles from the image itself. The image is checked for integrity and kept for audit and review.
- A sheet's candidate is taken from the machine read; a sheet whose candidate later moves shift in a
  new allocation run keeps the shift it was ingested with.
- Sheets uploaded after a normalisation do not trigger a new one on their own; the next key
  publication (or a manual trigger, not built yet) does.
- Logins are username + password only (no second factor, no password reset, no self-registration of
  candidate logins: demo logins are seeded). Tokens are HS256 with one shared secret (see DR27).
- Results learns candidates only from CandidatesRegistered, which started with this step: applications
  stored before it never reached results (a fresh clone has none).
- Unexplained: one test run hung in the Docker CLI before the test container started (stopped after
  10 minutes, then ran normally in 3 s); not reproduced.
- Every allocation run stores a full copy of the seats (9 lakh rows per run); old runs are not
  pruned yet.
- Invariant 3 ("every eligible candidate holds a seat") is checked against the active run's own
  snapshot: its seat rows must equal the eligible count it read, each for a different, still
  eligible candidate. (A first version used fee-settled timestamps to decide who was in the
  snapshot; at full scale it silently skipped candidates whose timestamps came from a moved test
  clock, so it was replaced.) Candidates who become eligible after a run are reported as waiting
  for the next run; there is no incremental allocation yet.

## 8. Use of AI and how its output was checked

**How I used AI.** I used Claude (chat) to read the brief, plan, and write prompts, and Claude Code in
VS Code to write most of the code, tests and docs. I reviewed every summary, asked Algohire when the
brief was unclear (the normalisation rules, DR18; and the update that a live deployment is not
required), and checked the running system by hand.

**How the work was checked.**
- 132 automated tests in 27 files (Vitest), run in Docker against real Postgres, Redis and MinIO:
  unit tests of the pure rules (allocation, relocation, scoring, normalisation, merit, notification
  routing), integration tests per service, and end-to-end tests that drive the scenario runner.
- Property-based tests (fast-check, fixed and printed seed) for invariants 2 and 3 (random sequences
  of eligibility, runs, re-runs, cancellations and photo changes) and invariant 4 (random sheet-intake
  sequences); run with 100 sequences each as well as the suite's default.
- The scenario runner: 14 scenarios, each followed by every service's invariant checks; the full run is
  in [run-all-output.txt](run-all-output.txt) (680/680 checks).
- Independent checks where possible: the payment gateway simulator's own ledger for charges and refunds,
  an independent re-implementation of scoring and normalisation in the runner, and the load test.
- Manual checks in the UI, with each demo role.

**Real problems found in AI-written code, and how each was caught** (each is in the git history):
- Fee view counted a callback as soon as it was received, before it was applied, so a test saw two callbacks on a PENDING fee; caught by a failing test (commit 5d56ea6).
- The invariant 3 check decided who was in the allocation snapshot by timestamps from a clock the tests move, so at full scale it silently skipped candidates; caught at 9 lakh scale and replaced by a count check (82b5b55).
- The allocation invariant check used `NOT EXISTS` and took over 5 minutes at 9 lakh; caught by the full-scale run, rewritten with `EXCEPT` (82b5b55).
- Two racing normalisation jobs wrote two identical normalisation versions; caught by the Scenario 10 run (f1d01d0).
- The scoring sweeper raced the re-scoring chunks and re-scored the rest of a shift in one big transaction; caught by the scenario runs (f1d01d0).
- The shared 1 MB request limit rejected 10,000-sheet manifests and the error was reported as a 500; caught while measuring at 20,000 sheets (9cbd50c).
- A rare test failure came from the fee view reading the fee and its callback count in two separate queries; caught by a full-suite run, fixed with one snapshot read (3b6b194).
- Normalisation counted sheets with an open barcode conflict; caught while checking the board's confirmed rules (83cd5da).
- The gateway simulator rewrote its whole state file on every change, which made 12,000 payments quadratic; caught by the Scenario 9 run at 12,000 (91fe5f3).
- "Why did my marks change?" crashed the page (blank) for a candidate with no marks yet; found by me in manual testing (1ba2f53).

**Lesson.** AI writes plausible code fast; the tests, invariant checks and scenario runs are what made
it trustworthy. Most of the problems above looked correct in review and were only caught by running the
system at scale or under failure.

## 9. Assumptions

Where the brief left something open, this is what was assumed (details and reasons in §2 and the DRs).

- No live deployment: per Algohire's update, the system runs locally; the load test numbers are reported and assumptions documented ([operations.md](operations.md)).
- Normalisation: population SD for each shift and overall, over candidates who appeared and were scored (sheets with an open barcode conflict excluded); full precision, rounded half away from zero to 2 decimals only at the end; a shift with SD 0 gets the overall mean (DR18; confirmed by Algohire).
- Raw marks are integer quarter-marks; a question with several correct answers accepts any one of them; a dropped question gives everyone +1 (DR18, §2).
- Merit: an earlier date of birth (the older candidate) ranks higher; roll number is the final tie-break, so every rank is unique (DR21).
- Fee waiver eligibility is taken from the application as declared; certificates are not verified (§2).
- The application time used as the allocation tie-break is stamped by the server from the controllable clock (§2); identical times are broken by applicant id (DR6).
- Accessibility needs come before preference and application time; a district with no suitable seat falls back to the fixed order D01, D02, ...; inside a district, the centre/shift with the most free seats; candidates do not choose shifts (DR6, §2).
- An allocation re-run reissues cards only for candidates whose seat changed (DR10).
- A centre cancellation moves only that centre's candidates, own shift first; a ground-floor holder who does not need it may be renumbered in the same centre and shift (DR31).
- Unreadable sheets never block scoring, but they block final publication (§2).
- Result-day identity is roll number + date of birth; lookups are rate limited per IP and per roll number (DR23, DR26).
- A correction can go live immediately or at a later minute, never before the previous revision (§2).
- Notifications: 13% of candidates by SMS and 87% by WhatsApp, chosen by a hash of the candidate id; candidates' phone numbers are not modelled (DR29).
- Department selections: the top 3,200/9,00,000 of the merit list, dealt round-robin to 40 departments; every revision is sent (DR30).
- Objections: ₹100 per question, decided only after the deadline, decisions final; only paid objections on upheld questions are refunded (DR32, §2).
- Applications come from seed data and the scenario runner, not a form (DR34).
