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

## 2. Conflicts and open questions, and what we decided

| Question | Decision |
|----------|----------|
| Callback says captured, status query says failed: who wins? | A capture always wins. A signed callback, or a status with a transaction id, means money moved. "Failed" only closes an order that is still open; it never undoes a capture. So FAILED -> PAID is an allowed fee transition. |
| Applicant retries while an earlier order's outcome is unknown | Never open a new order until the gateway has answered about every open one. If the gateway cannot be reached, refuse (503) rather than risk a second charge. |
| Create-order call times out: did the order exist? | We store the order (CREATING) before calling the gateway and use our own id as the gateway's merchant order id, so we can always ask about it later. |
| Two captures for one fee | Keep the first that settled the fee, refund the other. Refund is unique per gateway transaction and sent with an idempotency key, so it happens exactly once. |
| Who stamps the application time (the allocation tie-breaker)? | The server, from the controllable clock. Never the client. |
| Fee waiver eligibility | Taken from the application as declared. Verifying the category certificate is out of scope (documented limitation). |

## 3. Architecture diagram

To come.

## 4. Service and worker boundaries

| Service | Owns | Why |
|---------|------|-----|
| allocation | applications (preferences, accessibility, application time) | these are exactly the inputs to seat allocation |
| payments | fees, gateway orders, refunds, raw callbacks | money has its own consistency rules and audit needs |
| scoring | (to come) | |

Workers: `payments-worker` (ApplicationSubmitted consumer, reconciliation, refunds),
`allocation-worker` (FeeSettled consumer). Each is a separate process from the same image.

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

## 6. Scenario status

| # | Scenario | Status | Test | Runner |
|---|----------|--------|------|--------|
| 1 | Gateway timeout, duplicate and late callbacks | Passes | `services/payments/test/payments.test.ts`, `scenarios/test/scenario1.test.ts` | `run 1` |
| 2-18 | | Not started | | |

## 7. Known bugs and limitations

- No authentication yet: `GET /applications/:id` and `GET /fees/:applicantId` are open to anyone
  who knows the applicant's UUID (invariant 10 is not met yet).
- Gateway callbacks start a new trace: the gateway does not echo our trace ID, so a payment's trace
  is linked to the callback through the merchant order id, not through one trace ID.
- A capture whose amount differs from the order, or for an unknown order, is logged as an error
  for manual review and not settled automatically.
- Fee state changes are not kept as a history table yet (orders, refunds and raw callbacks are).

## 8. Use of AI and how its output was checked

To come.
