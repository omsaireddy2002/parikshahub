# Operations

## Deployed setup

## Seat allocation (measured)

Measured locally (Docker Desktop on a laptop, 8 GB VM, one allocation worker), scenario 2 at full
scale: 9,00,100 eligible applicants, 450 centres x 3 shifts = 9,38,790 seats (96% full).

| Step | Time |
|------|------|
| Generate demo data (9 lakh applicants, dev route) | 75 s |
| Read snapshot (keyset pages of 50,000) | 19 s |
| Compute allocation (pure function) | 5 s |
| Insert 9 lakh seat rows (10,000-row `unnest` statements) | 92 s |
| Validate (set-based, same transaction) + commit | 11 s |
| **Whole run** | **126-141 s** |
| Invariant check endpoint (allocation, 9 lakh) | 3-14 s |

Result at seed 42: 5,87,451 candidates got preference 1, 88,026 were placed outside their three
preferences (popular districts overflow), every accessibility need met. A second run on the same
data produced the identical `resultHash`. Peak worker memory about 620 MB (heap limit set to 3 GB).

What breaks first: the insert phase (one CPU-bound worker, ~10,000 rows/s through Prisma). Next
steps if needed: `COPY` instead of `INSERT ... unnest`, and pruning seat rows of old runs.
The invariant check first used `NOT EXISTS` and took over 5 minutes on freshly bulk-loaded tables
(stale statistics, one index probe per applicant); `EXCEPT` plus `ANALYZE` after bulk loads fixed it.

## Admit card release (measured)

Measured locally: Docker Desktop on a laptop (VM with 12 vCPUs, 8 GB), one MinIO, one Postgres.
**All 9 lakh PDFs were not generated on this laptop.** The figures below come from samples (4,000-card
benchmarks with 1, 2 and 4 workers, and 20,000-card scenario runs) and are extrapolated to 9 lakh.

### Generation throughput

Each admit-card worker process runs 2 chunk jobs at once, rendering 4 cards in parallel per job
(pdfkit + qrcode, then a MinIO upload and a conditional UPDATE). One process uses about 1.2 CPUs,
i.e. roughly **30 ms of CPU per card**. A card PDF is about **8 KB** (9 lakh cards ≈ 7 GB).

| Workers | Measured (cards/s) | Where | 9 lakh cards would take |
|---------|-------------------|-------|-------------------------|
| 1 | 35-44 | 4,000-card benchmarks (2 runs) | **5.7-7.1 hours** |
| 2 | 64-110 | 4,000-card benchmarks (2 runs) and a 20,000-card run with no kill | **2.3-3.9 hours** |
| 4 | 83-109 | 4,000-card benchmarks (2 runs) | **2.3-3.0 hours** |

One more 2-worker sample measured 29 cards/s; it overlapped a worker restart after scaling and is
treated as an outlier. Scenario 4 at 20,000 (2 workers until halfway, then 1 while the killed one
was down) averaged 46 cards/s.

**What stops scaling first here:** going from 2 to 4 workers barely helps on this laptop. Mid-run,
the 4 workers each used about 1.2 CPUs and MinIO used about 0.9 CPU: the single local MinIO and the
shared laptop CPU are the limit, not the queue or Postgres (Postgres stayed at 20-35% CPU).

**In production** each worker gets its own CPUs and object storage is S3 or a MinIO cluster.
Assuming the per-worker rate holds (about 40 cards/s), 16 workers would do about 640 cards/s, so
9 lakh cards in about **25 minutes**. That is 640 PUTs/s to object storage and 640 small
transactions/s on Postgres, both comfortable. Generate before announcing the release, not during it.

### Urgent regeneration (Scenario 5)

A photo change during a 20,000-card bulk run: the new card was **GENERATED 272 ms** after the
upload (an earlier run measured 502 ms), while **19,815 of 20,000** bulk cards were still pending.
The reserved urgent slot in each worker means it never waits for a bulk chunk to finish.

### "Where is my admit card?" during generation (Scenario 6)

5,000 status requests (100 concurrent, 1,000 different candidates) while a 20,000-card batch was
generating, against **one** allocation API container:

| Run | Throughput | p50 | p95 | p99 | Errors |
|-----|-----------|-----|-----|-----|--------|
| 1 | 1,109 req/s | 69 ms | 223 ms | 306 ms | 0 |
| 2 | 1,412 req/s | 60 ms | 126 ms | 148 ms | 0 |

Run 2 had a stale-cache bug (see below), so all of its answers were cache hits for GENERATED cards;
run 1 is the honest number (4,932 PENDING answers with queue position, 68 GENERATED with links).

Why it holds: each request is one Redis HGET (plus, for PENDING, a progress number cached for 2 s),
and downloads are presigned URLs straight to object storage, so Postgres is touched only on a cache
miss. 9 lakh downloads in 48 hours is about 5 requests/s on average; even a 100x peak is within what
one container served here, and the API scales horizontally.

### If Redis is wiped

Status reads fall back to Postgres (one indexed query per candidate) and refill the cache as they
go. `POST /internal/admit-cards/rebuild-status-cache` reloads every candidate's latest card in pages
of 10,000. Nothing in Redis is the only copy of anything.

### Things learned while measuring

- **Stale read model after a dev reset (fixed).** The dev data generator's reset deleted cards, then
  recreated the same seeded applicants with new version-1 cards; Redis still held "v1 GENERATED"
  and the old PDFs still existed at the same keys, so status answers pointed at stale cards.
  Scenario 6 passed anyway because it did not compare answers with the real cards. Fixed both: the
  reset clears the admit card cache, and Scenario 6 now checks every answer's card id and that it
  saw PENDING cards. In production cards are never deleted and versions only increase.
- **Scale-down mid-chunk.** `docker compose` gives a container 10 s to stop; a worker finishing a
  200-card chunk needs longer, was SIGKILLed, and its chunk was recovered as stalled about 30 s
  later (correct, but slow). The admit-card worker now has `stop_grace_period: 45s`.

## Result day

## What scales and what breaks first

## How queues drain

## Keeping marks and money correct

## Monitoring and alerts

## Rough monthly cost
