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

## Admit card release

## Result day

## What scales and what breaks first

## How queues drain

## Keeping marks and money correct

## Monitoring and alerts

## Rough monthly cost
