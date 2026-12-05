# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees,
centre allocation, admit cards, answer sheet scanning, scoring, answer key objections, result
publication and notifications.

> Status: foundation only (services, workers, broker, outbox, idempotent consumers, tests).
> Business features come next.

## One-command setup

Requires only Docker (with Compose v2). From a fresh clone:

```sh
docker compose up --build
```

This starts Postgres (one database and one login role per service), Redis, MinIO (with the
`answer-sheets` and `admit-cards` buckets), the three services, one worker per service, and the
web UI. Each service applies its own migrations on start.

| Component  | URL                                        |
|------------|--------------------------------------------|
| payments   | http://localhost:3001/health               |
| allocation | http://localhost:3002/health               |
| scoring    | http://localhost:3003/health               |
| web        | http://localhost:8080                      |
| MinIO      | http://localhost:9001 (minioadmin / minioadmin) |

## Run the tests

```sh
docker compose run --rm tests
```

Tests use their own `test_db`, so they never touch service data.

## Scale, stop and kill components

```sh
docker compose up -d --scale scoring-worker=3     # run 3 copies of a worker
docker compose kill payments-worker               # kill one component
docker compose start payments-worker              # bring it back
docker compose logs -f allocation-worker          # watch it
```

## Follow one request across services

Every log line is JSON with a `traceId`. Send a ping through the event path and grep for it:

```sh
curl -X POST -H "x-trace-id: my-trace-1" http://localhost:3001/dev/ping
docker compose logs | grep my-trace-1
```

## Repository layout

```
packages/shared     building blocks every service uses (outbox, consumer, queues, trace, clock)
services/payments   Express API + worker, own Prisma schema and migrations
services/allocation Express API + worker, own Prisma schema and migrations
services/scoring    Express API + worker, own Prisma schema and migrations
simulators/         gateway, SMS, WhatsApp, scanning hub and department simulators (to come)
scenarios/          seeded scenario runner (to come)
web/                React + Vite UI (placeholder)
docs/               solution, events, operations, OpenAPI
infra/postgres      database-per-service init script
```

## Documents

- [Solution document](docs/solution.md)
- [Event and queue catalogue](docs/events.md)
- [Operations](docs/operations.md)
- [OpenAPI specification](docs/openapi.yaml)
