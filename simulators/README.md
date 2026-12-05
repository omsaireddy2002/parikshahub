# Simulators

Stand-ins for the external parties, each with switches to inject failures.

| Simulator | Status | Port |
|-----------|--------|------|
| payment-gateway | built | 4001 |
| SMS vendor, WhatsApp vendor, scanning hub, department endpoint | to come | |

## payment-gateway

Merchant API: `POST /orders`, `GET /orders/status?merchantOrderId=`, `POST /refunds`.
Applicant side: `POST /orders/:gatewayOrderId/capture` (pay), `POST /orders/:gatewayOrderId/fail`.
Callbacks are signed: `x-gateway-signature` = hex HMAC-SHA256 of the raw body with `GATEWAY_HMAC_SECRET`.

Fault switches (`POST /admin/faults`, fields not sent reset to defaults):

| Field | Default | Effect |
|-------|---------|--------|
| `createDelayMs` | 0 | create order succeeds but responds this late (`-1` = never) |
| `captureDelayMs` | 0 | capture succeeds but responds this late (`-1` = never) |
| `callbackCount` | 1 | success callback sent N times (`0` = lost) |
| `delayOneCallback` | false | hold the last callback until `POST /admin/release-delayed` |
| `statusDisagree` | null | status query reports `FAILED`/`CREATED`/`NOT_FOUND` for captured orders |

Inspection: `GET /admin/ledger` (captures and refunds per customer), `POST /admin/reset`.
State is kept in memory and saved to `STATE_FILE` so a restart does not lose it.
