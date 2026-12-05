# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees,
centre allocation, admit cards, answer sheet scanning, scoring, answer key objections, result
publication and notifications.

> Status: foundation plus Scenario 1 (applications, exam fee payments, gateway simulator,
> scenario runner). See the scenario table in [docs/solution.md](docs/solution.md).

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
| results    | http://localhost:3004/health               |
| web        | http://localhost:8080                      |
| payment gateway simulator | http://localhost:4001/admin/faults |
| scanning hub simulator | http://localhost:4002/health |
| MinIO      | http://localhost:9001 (minioadmin / minioadmin) |

## Run the tests

```sh
docker compose run --rm tests
```

Integration tests use their own `test_db`. The end-to-end scenario test runs against the live
platform, so this command starts it if it is not already up.

## Run a scenario

```sh
docker compose run --rm scenarios list
docker compose run --rm scenarios run all --seed 42                # 1, 2, 4, 5, 6, 7, 10, 11, 12 in turn, then a summary
docker compose run --rm scenarios run all --seed 42 --applicants 3000   # the same, quicker
docker compose run --rm scenarios run 1 --seed 42
docker compose run --rm scenarios run 2 --seed 42                # allocation, 20,000 applicants
docker compose run --rm scenarios run 2 --seed 42 --scale full   # allocation, 9,00,000 applicants
docker compose run --rm scenarios run 4 --seed 42                # admit cards, a worker killed halfway
docker compose run --rm scenarios run 5 --seed 42                # photo change jumps the bulk run
docker compose run --rm scenarios run 6 --seed 42                # 5,000 status requests during generation
docker compose run --rm scenarios run 7 --seed 42                # hub upload breaks and resumes; same batch twice
docker compose run --rm scenarios run 10 --seed 42               # revised key: re-score, re-normalise, explain
docker compose run --rm scenarios run 11 --seed 42               # the same with a scoring worker killed mid-re-score
docker compose run --rm scenarios run 12 --seed 42               # results live at the announced minute; scoring stopped
# --applicants N overrides the size of any generated-data scenario
```

The runner drives the system only through its HTTP endpoints, injects faults into the simulators,
then checks every invariant and prints PASS/FAIL. It exits non-zero on any failure. The same seed
generates the same applicants and choices; it prints a trace ID you can grep for in the logs.

The `scenarios` and `tests` containers mount the Docker socket **for fault injection only**: Scenario 4
really kills an admit-card worker container (SIGKILL) halfway through a batch, and Scenario 11 a
scoring worker mid-re-score; both restart the container afterwards.

## Load test

After a result is published (e.g. `scenarios run 12`, then move the clock past the minute):

```sh
docker compose run --rm loadtest                                   # k6: 10..400 users, Redis then database
docker compose run --rm -e LEVELS="50 200" -e DURATION=30s loadtest
```

Results and analysis: [docs/operations.md](docs/operations.md#result-day-measured).

## Scale, stop and kill components

```sh
docker compose up -d --scale admit-card-worker=4  # run 4 copies of a worker (2 by default)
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
services/results    Express API + worker: publication, revisions, result-day read model
loadtest/           k6 script and runner for result lookups
simulators/         payment gateway simulator (SMS, WhatsApp, scanning hub, department to come)
scenarios/          seeded scenario runner
web/                React + Vite UI (placeholder)
docs/               solution, events, operations, OpenAPI
infra/postgres      database-per-service init script
```

## Documents

- [Solution document](docs/solution.md)
- [Event and queue catalogue](docs/events.md)
- [Operations](docs/operations.md)
- [OpenAPI specification](docs/openapi.yaml)
