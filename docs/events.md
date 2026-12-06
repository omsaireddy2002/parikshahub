# Event and queue catalogue

## Envelope

Every event on the broker has the same envelope (`packages/shared/src/events.ts`):

| Field | Type | Meaning |
|-------|------|---------|
| `eventId` | uuid | Unique per event. Consumers de-duplicate on it. |
| `type` | string | What happened, e.g. `FeeSettled`. |
| `version` | integer | Shape of `payload` for this type. A breaking change adds a new version. |
| `occurredAt` | ISO timestamp | From the controllable clock. |
| `traceId` | string | Trace of the request or job that caused it. |
| `producer` | string | The service that owns the data. |
| `payload` | object | Type- and version-specific body. |

Events carry IDs and facts, not personal details. A consumer that needs more asks the owning service.

## Delivery guarantees (outbox, relay, idempotent consumers)

1. **Outbox.** A producer writes the event to its own `outbox` table in the same database
   transaction as the business change. Both are committed, or neither is.
2. **Relay.** Each service's API process runs a relay that reads unpublished outbox rows
   (`FOR UPDATE SKIP LOCKED`, so several relays can run), adds one BullMQ job per subscriber
   to that subscriber's inbox queue (`jobId = eventId`), then marks the rows published.
3. **At-least-once.** If the relay crashes after publishing but before marking, the rows are
   published again. Events may therefore arrive twice, late, or out of order.
4. **Idempotent consumer.** The consumer inserts `(consumer, eventId)` into its own
   `processed_events` table in the same transaction as its handling. A second delivery
   finds the row and does nothing. If handling fails, the marker rolls back with it.

Subscriptions are declared in one place: `packages/shared/src/subscriptions.ts`.

## Events

### ApplicationSubmitted v1

| | |
|---|---|
| Producer | allocation (in the same transaction that stores the application) |
| Consumers | payments: creates the applicant's exam fee (`WAIVED` at once if `feeWaiver`) |
| Queue | `payments.events` |

```json
{
  "applicationId": "8d1c…-uuid",
  "feeWaiver": false,
  "submittedAt": "2026-12-05T10:00:00.000Z"
}
```

Consumer rules: the fee table's unique `(applicant_id, purpose)` with `skipDuplicates` means
even a different event for the same applicant cannot create a second fee.

### FeeSettled v1

| | |
|---|---|
| Producer | payments (in the same transaction that moves the fee to `PAID` or `WAIVED`) |
| Consumers | allocation: marks the application `ELIGIBLE` |
| Queue | `allocation.events` |

```json
{
  "applicantId": "8d1c…-uuid",
  "purpose": "EXAM_FEE",
  "status": "PAID",
  "amountPaise": 50000,
  "gatewayTxnId": "txn_…",
  "settledAt": "2026-12-05T10:03:12.000Z"
}
```

`amountPaise` is 0 and `gatewayTxnId` is null when `status` is `WAIVED`. A fee settles at most
once (`PAID` and `WAIVED` are final states), so this event is emitted at most once per applicant.
Consumer rule: conditional update `WHERE status = 'SUBMITTED'`, so a late or repeated event is a no-op.

### AllocationCompleted v1

| | |
|---|---|
| Producer | allocation (in the same transaction that writes the run's seats and makes it ACTIVE) |
| Consumers | allocation (its own worker): issues the run's admit cards (withdraw / supersede / create PENDING, then enqueue chunks; for a run derived from a centre cancellation, the new cards go on the urgent queue instead) |
| Queue | `allocation.events` |

```json
{
  "runId": "5b0e…-uuid",
  "inputHash": "sha256 of the snapshot",
  "resultHash": "sha256 of sorted (applicantId, centreId, shift, seatNumber)",
  "eligibleCount": 900000,
  "allocatedCount": 900000,
  "outsidePreferenceCount": 0,
  "accessibilityCount": 22512,
  "completedAt": "2026-12-05T11:00:00.000Z"
}
```

The seats themselves are not in the event (9 lakh rows); consumers read them from allocation's API.
Two runs on the same data carry the same `inputHash` and `resultHash`.

Consumer rules: one transaction (15-minute timeout, as it may create 9 lakh cards). Candidates whose
seat is unchanged keep their card, so a re-run with the same result issues nothing. The chunk jobs
are enqueued after commit (deterministic job ids); a sweeper re-enqueues them if that step was lost.

### AdmitCardIssued v1

| | |
|---|---|
| Producer | allocation admit-card worker, in the same transaction that marks the card GENERATED (only the attempt that wins the conditional update emits it) |
| Consumers | none yet (notifications will subscribe: "your admit card is ready" / "your card was reissued") |
| Queue | none yet |

```json
{
  "cardId": "0b8f…-uuid",
  "applicantId": "8d1c…-uuid",
  "version": 2,
  "previousVersion": 1,
  "runId": "5b0e…-uuid",
  "centreId": "C117",
  "shift": 2,
  "issuedAt": "2026-12-05T12:00:00.000Z"
}
```

`previousVersion` is set when the card replaces an earlier one (photo change, moved seat); that
earlier version is already SUPERSEDED and its QR code answers INVALID. Exactly one event per card version.

### AdmitCardWithdrawn v1

| | |
|---|---|
| Producer | allocation worker, in the AllocationCompleted transaction, for candidates with no seat in the new run |
| Consumers | none yet (notifications) |
| Queue | none yet |

```json
{ "cardId": "…", "applicantId": "…", "version": 1, "reason": "no seat in allocation run 5b0e…", "withdrawnAt": "…" }
```

### SeatsAssigned v1

| | |
|---|---|
| Producer | allocation, in the same transaction that makes a run ACTIVE (alongside AllocationCompleted) |
| Consumers | scoring: keeps its own roster (who sits which shift) |
| Queue | `scoring.events` |

```json
{
  "runId": "5b0e…-uuid",
  "runCompletedAt": "2026-12-05T11:00:00.000Z",
  "batchNo": 0,
  "batchCount": 900,
  "assignments": [["8d1c…-uuid", "C117", 2, 345], ["…", "C042", 1, 12]]
}
```

About 1,000 seats per event (9 lakh seats = 900 events of about 70 KB), as compact tuples
`[applicantId, centreId, shift, seatNumber]`, so no single message is huge. Scoring stores each run's
roster separately; a run's roster is complete when all `batchCount` batches arrived (a batch applied
twice is skipped by `(run_id, batch_no)`); the current roster is the latest complete run by
`runCompletedAt`, so batches of two runs arriving interleaved cannot mix.

*Why events and not an API call or a shared table:* scoring needs the roster before sheets arrive and
must keep working when allocation is down; the brief forbids reading another service's database;
events give a versioned, replayable copy. Cost: 900 messages per run; a pointer to a roster file in
object storage would be cheaper at larger scale.

### KeyRevised v1

| | |
|---|---|
| Producer | scoring, in the same transaction that inserts the new answer key version |
| Consumers | scoring (process manager): starts a re-scoring process (RESCORING) and queues its chunks |
| Queue | `scoring.events` |

```json
{ "keyVersionId": "…", "shift": 1, "version": 2, "status": "PROVISIONAL", "previousKeyVersionId": "…", "reason": "revised after objections", "publishedAt": "…" }
```

Every published version, including the first, starts a process. A newer version for the same shift
supersedes an unfinished older process.

### ShiftRescored v1

| | |
|---|---|
| Producer | scoring, in the transaction that moves a process RESCORING -> NORMALISING (when the counts match) |
| Consumers | scoring (process manager): queues the normalisation step |
| Queue | `scoring.events` |

```json
{ "processId": "…", "keyVersionId": "…", "shift": 1, "sheetsScored": 99812 }
```

### NormalisationCompleted v1

| | |
|---|---|
| Producer | scoring, in the transaction that stores a normalisation version and marks its processes DONE |
| Consumers | results: records the snapshot and imports it (job `results.import`) |
| Queue | `results.events` |

```json
{
  "normalisationVersionId": "…", "version": 3, "keyVersionIds": { "1": "…", "2": "…", "3": "…" }, "candidates": 298500,
  "snapshotBucket": "normalisation-snapshots", "snapshotKey": "v3-….ndjson.gz", "snapshotSha256": "…", "completedAt": "…"
}
```

The ~9 lakh marks are **not** in the event: they are a gzipped NDJSON file in object storage (one
line per candidate: applicantId, shift, rawQuarters, normalisedHundredths, wrong, sheetId), written
before the version commits (so the event never points at a missing file). The consumer checks the
sha256 before importing, and the import is one transaction. *Why a file and not batched events:*
one file per version is atomic (a version is either fully there or not), cheap to re-read for a
rebuild, and keeps 9 lakh rows out of Redis/BullMQ; the event is the transactional notification.

### CandidatesRegistered v1

| | |
|---|---|
| Producer | allocation: with each submitted application (same transaction as ApplicationSubmitted), and from the bulk demo generator |
| Consumers | results: upserts candidates (name, date of birth, roll number) for merit and lookups |
| Queue | `results.events` |

```json
{ "candidates": [{ "applicantId": "…", "rollNumber": "R100000123", "name": "…", "dateOfBirth": "1998-04-17" }] }
```

1 candidate per API submission, up to 1,000 per event for bulk data. A dedicated event (rather than
adding personal details to ApplicationSubmitted) so payments, which consumes ApplicationSubmitted,
never receives names and dates of birth.

### ResultPublished v1

| | |
|---|---|
| Producer | results worker, in the transaction that records a revision LIVE (after its minute) |
| Consumers | notifications: records the revision and queues `notifications.import` (candidate notifications and department webhooks) |
| Queue | `notifications.events` |

```json
{ "publicationId": "…", "revisionId": "…", "revisionNo": 2, "normalisationVersionId": "…", "liveFrom": "…", "reason": "shift 1 normalisation corrected", "candidates": 900000,
  "archiveBucket": "results-archive", "archiveKey": "revisions/…/rev-2-….ndjson.gz", "rowsSha256": "…" }
```

`archiveBucket`, `archiveKey` and `rowsSha256` were added to v1 without a new version: they are
additions, and a consumer that ignores unknown fields is unaffected. Notifications reads the revision's
rows from that file (9 lakh rows do not fit in an event) and refuses it if the checksum does not match.

Lookups do not wait for this event: a revision becomes visible at its minute through the read
model's pointer; this event records and announces it.

### AlertRaised v1

| | |
|---|---|
| Producer | scoring, in the same transaction that parks a sheet as CORRUPT (the alert exists if and only if the sheet is parked) |
| Consumers | notifications: stores it (with the event's trace ID), logs it at error level, shows it to the audience role (`GET /alerts`) |
| Queue | `notifications.events` |

```json
{ "alertType": "CORRUPT_SHEET", "severity": "error", "audience": "SCANNING_OPERATOR",
  "message": "Sheet SH-… from HUB-A (batch A-1) has a corrupt image: rescan and upload it again.",
  "details": { "sheetId": "…", "hubId": "HUB-A", "batchId": "A-1", "imageKey": "…" }, "raisedAt": "…" }
```

Notifications also records its own alerts directly (`DEPARTMENT_DELIVERY_FAILED`, audience CONTROLLER)
when a department webhook has failed for 3 days.

### CandidatesMoved v1

| | |
|---|---|
| Producer | allocation worker, in the transaction that applies a centre cancellation (Scenario 3) |
| Consumers | notifications: one CENTRE_CHANGE notification per moved candidate per channel (unique key with the cancellation id) |
| Queue | `notifications.events` |

```json
{ "cancellationId": "…", "runId": "…", "centreId": "C003", "shift": null, "reason": "building declared unsafe",
  "batchNo": 0, "batchCount": 1,
  "moves": [ { "applicantId": "…", "rollNumber": "R100000123", "kind": "CENTRE_CANCELLED",
               "from": { "centreId": "C003", "shift": 1, "seatNumber": 17 },
               "to": { "centreId": "C011", "centreName": "Exam Centre C011", "districtCode": "D11", "shift": 1, "seatNumber": 642 } } ] }
```

Up to 1,000 moves per event. `kind` is `SEAT_RENUMBERED` for a candidate who keeps centre and shift but
gets another seat number (to free a ground-floor seat). The same transaction also writes
AllocationCompleted (the derived run; its consumer reissues only the moved candidates' cards, on the
urgent queue) and SeatsAssigned (the derived run's whole roster, for scoring).

### ObjectionFiled v1

| | |
|---|---|
| Producer | scoring, in the transaction that stores a candidate's new objections (Scenario 9) |
| Consumers | payments: one OBJECTION fee per question, reference `{keyVersionId}:{question}`, ₹100 (unique per applicant + purpose + reference) |
| Queue | `payments.events` |

```json
{ "applicantId": "…", "keyVersionId": "…", "shift": 2, "questions": [12, 47], "filedAt": "…" }
```

Only questions newly filed are listed (filing the same question again changes nothing).

### ObjectionPaid v1

| | |
|---|---|
| Producer | payments, in the transaction that settles an objection fee (instead of FeeSettled, which means "exam fee paid") |
| Consumers | scoring: marks the objection paid |
| Queue | `scoring.events` |

```json
{ "applicantId": "…", "keyVersionId": "…", "question": 47, "amountPaise": 10000, "gatewayTxnId": "…", "paidAt": "…" }
```

### ObjectionDecided v1

| | |
|---|---|
| Producer | scoring, in the transaction that records the subject expert's (final) decision on one question |
| Consumers | payments: records it; if UPHELD, one OBJECTION_UPHELD refund for every PAID fee on that question (a fee paid later is refunded when it settles) |
| Queue | `payments.events` |

```json
{ "keyVersionId": "…", "shift": 2, "question": 47, "decision": "UPHELD", "decidedAt": "…" }
```

### system.ping v1

Smoke test of the event path (`POST /dev/ping`, dev only). Producer: any service. Consumers: all.
Payload: `{}`.

## Queues and retry rules

| Queue | Producer | Consumer (process) | Jobs | Concurrency |
|-------|----------|--------------------|------|-------------|
| `payments.events` | outbox relays | payments-worker | events for payments | `WORKER_CONCURRENCY` (4) |
| `allocation.events` | outbox relays | allocation-worker | events for allocation | 4 |
| `scoring.events` | outbox relays | scoring-worker | events for scoring | 4 |
| `payments.maintenance` | BullMQ job schedulers | payments-worker | `reconcile` every 30s, `refunds` every 10s (drains in batches of 50, up to 5,000 per job; exam fee extra charges and upheld objections alike) | 1 |
| `allocation.runs` | allocation API (`POST /allocation/runs`, `POST /allocation/cancellations`) | allocation-worker | `allocate` `{ runId }`, priority BULK, jobId = runId; `cancel` `{ cancellationId }`, priority URGENT, jobId `cancel-{id}` | 1 (plus a DB advisory lock across workers) |
| `admit-cards.bulk` | allocation-worker (after AllocationCompleted), sweeper | admit-card-worker | `chunk` `{ batchId, chunkNo }`, jobId `{batchId}-{chunkNo}`, 200 cards per chunk | `CARD_WORKER_CONCURRENCY` (2) per process, 4 cards in parallel per job |
| `admit-cards.urgent` | allocation API (photo change), AllocationCompleted consumer for a CANCELLATION run, sweeper | admit-card-worker | `card` `{ cardId }`, jobId `card-{cardId}` | 1 reserved slot per process |
| `admit-cards.maintenance` | BullMQ job scheduler | admit-card-worker | `sweep` every 30s: re-enqueue chunks/cards still PENDING after a minute | 1 |
| `scoring.ingest` | scoring API (each newly stored sheet), sweeper | scoring-worker | `ingest` `{ sheetId }`, jobId `ingest-{sheetId}` | 8 per process |
| `scoring.rescore` | KeyRevised consumer, sweeper | scoring-worker | `rescore` `{ processId, chunkNo }`, jobId `rescore-{processId}-{chunkNo}` (64 chunks over 1,024 fixed hash buckets); sweep jobs `rescore-{processId}-sweep-{minute}` | 2 per process |
| `scoring.normalise` | ShiftRescored consumer, sweeper | scoring-worker | `normalise` `{ processId }`, jobId `normalise-{processId}` | 1 (plus a DB advisory lock) |
| `scoring.review` | ingestion | (a review screen, Scenario 8: to come) | `review` `{ sheetId, reason }`, jobId `review-{sheetId}` | - |
| `results.events` | outbox relays | results-worker | CandidatesRegistered, NormalisationCompleted | 4 |
| `results.import` | NormalisationCompleted consumer | results-worker | `import` `{ normalisationVersionId }`, jobId `import-{id}` | 1 |
| `results.build` | results API (schedule / revision) | results-worker | `build` `{ revisionId }`, jobId `build-{revisionId}` | 1 |
| `scoring.maintenance` | BullMQ job scheduler | scoring-worker | `sweep` every 30s: re-enqueue sheets stuck in RECEIVED; sweep open processes | 1 |
| `notifications.events` | outbox relays | notifications-worker | ResultPublished, AlertRaised | 2 |
| `notifications.import` | ResultPublished consumer | notifications-worker | `import` `{ revisionId, archiveBucket, archiveKey, rowsSha256 }`, jobId `import-{revisionId}` | 1 |
| `notifications.sms` | import, receipt sweep (fallbacks) | notifications-worker | `send` `{ notificationId }`, jobId = notification id; **global limiter 8 per 100 ms (80/s) across all workers**; 12 attempts | 5 per process |
| `notifications.whatsapp` | import, receipt sweep (fallbacks) | notifications-worker | same; global limiter 50 per 100 ms (500/s) | 20 per process |

The name `notifications.maintenance` is declared in `services/notifications/src/queues.ts` but not used:
there is no such queue. The notifications worker runs its receipt sweep and department dispatch on a
2-second timer instead.

Every queue has the same defaults (`packages/shared/src/queues.ts`):

- **Retries:** 5 attempts, exponential back-off starting at 1s (1s, 2s, 4s, 8s).
- **Dead letters:** after the last attempt (or an `UnrecoverableError`), a copy goes to
  `<queue>.dlq` with the failure reason and an error is logged. The job also stays in BullMQ's
  failed set, so nothing is lost if the process dies at that moment.
- **Priority:** `PRIORITY.URGENT` (1), `NORMAL` (5), `BULK` (10). Lower is served first.
- **Unknown event types** are acknowledged and logged, not failed (a newer producer may emit
  events this consumer does not handle yet). An **unsupported version** of a known type fails
  and ends in the DLQ, so a human notices.

Job schedulers produce one job per interval however many worker copies run.

`allocation.runs` overrides two defaults for long jobs: `lockDuration` 60s (renewed while the worker
lives; a killed worker's job is re-queued once the lock expires) and `maxStalledCount` 5. A run whose
data cannot be allocated fails with `UnrecoverableError` (no retries: the answer would be the same)
and goes to the DLQ; its report is stored on the run.

`admit-cards.bulk` uses `lockDuration` 30s and `maxStalledCount` 5: a chunk whose worker is killed is
re-queued about 30s later and the retry renders only the cards still PENDING. A chunk where some cards
fail (e.g. a missing photo) finishes the others, then fails so the retry covers just the leftovers;
the failing cards keep `last_error` and show as `failed` in the progress endpoint.

Why a separate urgent queue instead of one queue with priorities: with priorities, an urgent card
waits until some worker slot finishes its current bulk chunk (up to a whole chunk). A reserved
urgent consumer in every worker process is idle almost always, so the card starts at once.
Cost: one extra Redis connection per worker process.

Scoring specifics: an ingestion job for a **corrupt image** marks the sheet CORRUPT and fails with
`UnrecoverableError`: no retries, straight to `scoring.ingest.dlq`, an error is logged, and nothing
queued behind it waits. A **re-scoring chunk** is one transaction (`ON CONFLICT (sheet, key) DO
NOTHING`): a killed worker's chunk rolls back and is re-run by another worker after its 30s lock
expires; a chunk that exhausts its retries marks the process FAILED (step RESCORING, reason).
A normalisation that exhausts its retries marks it FAILED (step NORMALISING).

Notification specifics: a send job's id is the notification id, which is also the idempotency key
sent to the vendor; a retried send that the vendor already accepted gets the same message id back and
nothing is sent twice. A 429 from the vendor is retried with back-off (back-pressure, not failure).
Every 2 seconds each notifications worker runs the receipt sweep (SMS with no receipt after 2 minutes:
PRESUMED_DROPPED and a WhatsApp FALLBACK; WhatsApp with no receipt after 10 minutes: an SMS FALLBACK
if SMS was not tried, otherwise unreached) and the department dispatcher. Both are safe to run in
several workers at once (atomic `UPDATE ... RETURNING`, `ON CONFLICT DO NOTHING`, `FOR UPDATE SKIP LOCKED`).

## Dead-letter queues

`payments.events.dlq`, `allocation.events.dlq`, `scoring.events.dlq`, `payments.maintenance.dlq`, `allocation.runs.dlq`,
`admit-cards.bulk.dlq`, `admit-cards.urgent.dlq`, `admit-cards.maintenance.dlq`, `scoring.ingest.dlq`,
`scoring.rescore.dlq`, `scoring.normalise.dlq`, `scoring.maintenance.dlq`, `results.events.dlq`, `results.import.dlq`,
`results.build.dlq`, `notifications.events.dlq`, `notifications.import.dlq`, `notifications.sms.dlq`, `notifications.whatsapp.dlq`.
Each entry: `{ queue, jobId, name, data, failedReason }`.

## Versioning

To come (scenario 17). Rule already in place: a payload change that breaks consumers is a new
`version`, and the producer keeps emitting the old version until every consumer handles the new one.

## Payment gateway callbacks (inbound, not on the broker)

`POST /gateway/callback` on payments. Signed by the gateway:
`x-gateway-signature = hex(HMAC-SHA256(GATEWAY_HMAC_SECRET, raw request body))`, compared in
constant time. Every callback is stored raw in `gateway_callbacks` (including rejected ones).
The gateway transaction id is the idempotency key. Duplicates return 200 so the gateway stops retrying.

## Vendor delivery receipts (inbound, not on the broker)

`POST /vendors/sms/receipts` and `POST /vendors/whatsapp/receipts` on notifications.
`x-vendor-signature = hex(HMAC-SHA256(VENDOR_HMAC_SECRET, raw body))`; unsigned receipts get 401.
Body `{ messageId, idempotencyKey, status: "DELIVERED", deliveredAt }`. A receipt only moves a
notification whose id and vendor message id both match, from SENT or PRESUMED_DROPPED to DELIVERED
(a late receipt still counts; a repeated one changes nothing).

## Department notifications and how to verify them

For every result revision, each of the 40 recruiting departments receives one `POST` to its
registered URL with its selections for that revision, **in revision order**, retried with back-off
(30 s doubling to 1 hour) for up to 3 days while the department answers with an error or times out.

Headers:

| Header | Meaning |
|--------|---------|
| `X-PH-Timestamp` | Unix seconds when this attempt was sent (real time) |
| `X-PH-Signature` | hex HMAC-SHA256 with the department's secret over `"<X-PH-Timestamp>.<raw body>"` |
| `X-PH-Revision` | the revision number (also in the body) |
| `X-PH-Delivery` | delivery id, the same on every retry of this revision (also in the body) |

Body:

```json
{ "deliveryId": "…", "departmentCode": "DEPT-07", "revisionNo": 3, "revisionId": "…", "publishedAt": "…",
  "changedSincePrevious": true, "selectionHash": "…",
  "selected": [ { "rank": 7, "rollNumber": "R100000123", "name": "…", "normalisedMarks": 141.25 } ] }
```

**How a department verifies a notification** (the department simulator does exactly this):

1. Read the raw body bytes before parsing JSON (the signature covers the exact bytes).
2. Reject (401) if `X-PH-Timestamp` is missing or more than 300 seconds from your own clock. This
   stops an old captured request from being replayed later.
3. Compute `hex(HMAC-SHA256(secret, timestamp + "." + rawBody))` and compare it with
   `X-PH-Signature` **in constant time**. Reject (401) if different: the body or timestamp was
   changed, or it was signed with another department's secret. A replay with a fresh timestamp fails
   here, because the old signature does not cover the new timestamp.
4. If `revisionNo` is less than or equal to the last revision you processed, answer 200 and ignore
   it: it is a retry of something you already have (or an older revision). Answering 200 stops retries.
5. Otherwise store it, remember `revisionNo` as the last processed, and answer 2xx. Any other answer
   (or no answer within 10 s) means "try again later".

Secrets: one per department, issued out of band. In this repository they are derived from a dev seed
(`departmentSecret(seed, code)` in `packages/shared/src/signing.ts`); production would issue random
secrets and allow two at once during rotation.
