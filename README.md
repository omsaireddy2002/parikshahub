# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees,
centre allocation, admit cards, answer sheet scanning, scoring, answer key objections, result
publication and notifications.

> Status: scenarios 1-7, 9-13 and 16 pass; 8 and 14 are partial; 15, 17 and 18 are not built. See the scenario table in
> [docs/solution.md](docs/solution.md).
>
> **Runs locally; no public deployment.** Per Algohire's update, a live deployment is not required: the system
> runs locally, the load test numbers are reported, and assumptions are documented. Everything runs on one machine with Docker Compose, and the
> walkthrough is recorded against that local setup. Scale is shown with scaled-down runs (3,000 and
> 20,000 candidates; 9 lakh for allocation), the k6 load test, and extrapolations whose assumptions
> are written down in [docs/operations.md](docs/operations.md).

Walkthrough video: https://www.loom.com/share/df74dbb69aa544ad9c1fbde39a739c56 (2:58; two short silent waits trimmed)

## One-command setup

Requires only Docker (with Compose v2). From a fresh clone:

```sh
docker compose up --build
```

This starts Postgres (one database and one login role per service), Redis, MinIO, the six services
and their workers, the simulators (payment gateway, scanning hub, SMS vendor, WhatsApp vendor, 40
department endpoints) and the web UI. Each service applies its own migrations on start.

| Component  | URL                                        |
|------------|--------------------------------------------|
| payments   | http://localhost:3001/health               |
| allocation | http://localhost:3002/health               |
| scoring    | http://localhost:3003/health               |
| results    | http://localhost:3004/health               |
| identity   | http://localhost:3005/health               |
| notifications | http://localhost:3006/health            |
| **web UI** | **http://localhost:8080** (all APIs under /api/<service>/) |
| web        | http://localhost:8080                      |
| payment gateway simulator | http://localhost:4001/admin/faults |
| scanning hub simulator | http://localhost:4002/health |
| SMS vendor simulator (100/s, ~2% silent drops) | http://localhost:4003/admin/stats |
| WhatsApp vendor simulator (late receipts) | http://localhost:4004/admin/stats |
| department endpoints simulator (40 departments) | http://localhost:4005/admin/received |
| MinIO      | http://localhost:9001 (minioadmin / minioadmin) |

## Open the UI and log in

After `docker compose up --build`, open **http://localhost:8080**. The demo logins below are created
automatically by the `demo-seed` job (run it again any time: `docker compose run --rm demo-seed`).

**Demo credentials only: fictional people, never reuse these passwords anywhere.**

| Role | Username | Password | What the page shows |
|------|----------|----------|---------------------|
| Exam controller | `controller` | `Controller@2026` | allocation runs, admit card progress, result publication, demo clock, System health |
| Finance | `finance` | `Finance@2026` | fees, refunds, invariant 1 check |
| Subject expert | `expert` | `Expert@2026` | answer key versions, publish a revision, re-scoring processes |
| Scanning operator | `scanner` | `Scanner@2026` | alerts (e.g. corrupt sheets), batches per hub, missing sheets, review queue |
| Helpdesk | `helpdesk` | `Helpdesk@2026` | find a candidate: admit card status, why marks changed (no photo) |
| Department | `department` | `Department@2026` | published result revisions |
| Candidate (fee unpaid) | `candidate1` | `Candidate1@2026` | Asha Demo, DOB 1998-04-17: try the Pay button |
| Candidate (fee paid) | `candidate2` | `Candidate2@2026` | Ravi Demo, DOB 1999-11-02 |
| Candidate (fee waived) | `candidate3` | `Candidate3@2026` | Meena Demo, DOB 2000-01-25 |

Roll numbers are printed by the seed (on a fresh platform: R100000001, R100000002, R100000003).
Result lookup needs no login (`#/results`, roll number + date of birth).

To see the demo candidates go all the way to a published result, run Scenario 12
(`docker compose run --rm scenarios run 12 --seed 42`): it allocates, uploads a sheet for every
candidate on the roster (the demo ones included), scores with FINAL keys and publishes.

## Run the tests

```sh
docker compose run --rm tests
```

Integration tests use their own `test_db`. The end-to-end scenario test runs against the live
platform, so this command starts it if it is not already up. The full suite takes about 15 minutes on a
laptop (870 s measured on a fresh clone), most of it in the end-to-end scenario tests.

Fresh clone on 6 Dec 2026: 132/132 tests, scenario 4 51/51.

Random-sequence (property-based) tests of invariants 2, 3 and 4 run in the suite with a fixed, printed
seed; to run many more: `docker compose run --rm -e PROPERTY_RUNS=500 tests npx vitest run property`.

## Run a scenario

```sh
docker compose run --rm scenarios list
docker compose run --rm scenarios run all --seed 42                # 1-7, 9-14, 16 in turn, then a summary
docker compose run --rm scenarios run all --seed 42 --applicants 3000   # the same, quicker
docker compose run --rm scenarios run 1 --seed 42
docker compose run --rm scenarios run 2 --seed 42                # allocation, 20,000 applicants
docker compose run --rm scenarios run 2 --seed 42 --scale full   # allocation, 9,00,000 applicants
docker compose run --rm scenarios run 3 --seed 42                # a centre with ~900 candidates cancels; only they move
docker compose run --rm scenarios run 4 --seed 42                # admit cards, a worker killed halfway
docker compose run --rm scenarios run 5 --seed 42                # photo change jumps the bulk run
docker compose run --rm scenarios run 6 --seed 42                # 5,000 status requests during generation
docker compose run --rm scenarios run 7 --seed 42                # hub upload breaks and resumes; same batch twice
docker compose run --rm scenarios run 9 --seed 42                # 12,000 paid objections; upheld ones refunded exactly once
docker compose run --rm scenarios run 10 --seed 42               # revised key: re-score, re-normalise, explain
docker compose run --rm scenarios run 11 --seed 42               # the same with a scoring worker killed mid-re-score
docker compose run --rm scenarios run 12 --seed 42               # results live at the announced minute; scoring stopped
docker compose run --rm scenarios run 13 --seed 42               # notify 20,000 candidates: SMS limit, drops, WhatsApp fallback
docker compose run --rm scenarios run 14 --seed 42               # a department down for a simulated day gets every revision, in order
docker compose run --rm scenarios run 16 --seed 42               # a corrupt sheet: others unaffected, scanning operator alerted
# --applicants N overrides the size of any generated-data scenario
```

The runner drives the system only through its HTTP endpoints, injects faults into the simulators,
then checks every invariant and prints PASS/FAIL. It exits non-zero on any failure. The same seed
generates the same applicants and choices; it prints a trace ID you can grep for in the logs.

The `scenarios` and `tests` containers mount the Docker socket **for fault injection only**: Scenario 4
really kills an admit-card worker container (SIGKILL) halfway through a batch, and Scenario 11 a
scoring worker mid-re-score; both restart the container afterwards.

**Scenarios reset and reuse service data** (seeded applicants, allocation runs, sheets, results), so
after running them the demo data no longer matches a fresh start. For a clean demo afterwards:

```sh
docker compose down -v && docker compose up --build -d
```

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
services/identity   Express API: logins, roles, access tokens
services/notifications Express API + worker: SMS/WhatsApp notifications, department webhooks, alerts
loadtest/           k6 script and runner for result lookups
simulators/         payment gateway, scanning hub, SMS / WhatsApp vendor, department endpoint simulators
scenarios/          seeded scenario runner
web/                React + Vite UI (one page per role) and the nginx proxy to every service
docs/               solution, events, operations, OpenAPI
infra/postgres      database-per-service init script
```

## Documents

- [Solution document](docs/solution.md)
- [Event and queue catalogue](docs/events.md)
- [Operations](docs/operations.md)
- [OpenAPI specification](docs/openapi.yaml)
- [Full scenario run output](docs/run-all-output.txt) (14/14 scenarios, 680/680 checks, seed 42, 3,000 applicants)
