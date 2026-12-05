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
| Consumers | allocation (its own worker): issues the run's admit cards (withdraw / supersede / create PENDING, then enqueue chunks) |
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

### system.ping v1

Smoke test of the event path (`POST /dev/ping`, dev only). Producer: any service. Consumers: all.
Payload: `{}`.

## Queues and retry rules

| Queue | Producer | Consumer (process) | Jobs | Concurrency |
|-------|----------|--------------------|------|-------------|
| `payments.events` | outbox relays | payments-worker | events for payments | `WORKER_CONCURRENCY` (4) |
| `allocation.events` | outbox relays | allocation-worker | events for allocation | 4 |
| `scoring.events` | outbox relays | scoring-worker | events for scoring | 4 |
| `payments.maintenance` | BullMQ job schedulers | payments-worker | `reconcile` every 30s, `refunds` every 10s | 1 |
| `allocation.runs` | allocation API (`POST /allocation/runs`) | allocation-worker | `allocate` `{ runId }`, priority BULK, jobId = runId | 1 (plus a DB advisory lock across workers) |
| `admit-cards.bulk` | allocation-worker (after AllocationCompleted), sweeper | admit-card-worker | `chunk` `{ batchId, chunkNo }`, jobId `{batchId}-{chunkNo}`, 200 cards per chunk | `CARD_WORKER_CONCURRENCY` (2) per process, 4 cards in parallel per job |
| `admit-cards.urgent` | allocation API (photo change), sweeper | admit-card-worker | `card` `{ cardId }`, jobId `card-{cardId}` | 1 reserved slot per process |
| `admit-cards.maintenance` | BullMQ job scheduler | admit-card-worker | `sweep` every 30s: re-enqueue chunks/cards still PENDING after a minute | 1 |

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

## Dead-letter queues

`payments.events.dlq`, `allocation.events.dlq`, `scoring.events.dlq`, `payments.maintenance.dlq`, `allocation.runs.dlq`,
`admit-cards.bulk.dlq`, `admit-cards.urgent.dlq`, `admit-cards.maintenance.dlq`.
Each entry: `{ queue, jobId, name, data, failedReason }`.

## Versioning

To come (scenario 17). Rule already in place: a payload change that breaks consumers is a new
`version`, and the producer keeps emitting the old version until every consumer handles the new one.

## Payment gateway callbacks (inbound, not on the broker)

`POST /gateway/callback` on payments. Signed by the gateway:
`x-gateway-signature = hex(HMAC-SHA256(GATEWAY_HMAC_SECRET, raw request body))`, compared in
constant time. Every callback is stored raw in `gateway_callbacks` (including rejected ones).
The gateway transaction id is the idempotency key. Duplicates return 200 so the gateway stops retrying.

## Department notifications and how to verify them

To come. They will be signed the same way as gateway callbacks (`packages/shared/src/signing.ts`).
