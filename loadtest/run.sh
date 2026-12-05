#!/bin/sh
# Result lookup load test: 20 s at each concurrency, from Redis then from the
# database fallback. Needs a published result (run scenario 12 first).
#   docker compose run --rm loadtest
#   docker compose run --rm -e LEVELS="50 200" -e DURATION=30s loadtest
LEVELS="${LEVELS:-10 50 100 200 400}"
SOURCES="${SOURCES:-redis db}"
DURATION="${DURATION:-20s}"

echo "Result lookups, $DURATION per level (latency in ms; unexpected = wrong status, incl. errors)"
echo "source   vus    req/s      p50      p95      p99      max unexpected  requests"
for source in $SOURCES; do
  for vus in $LEVELS; do
    k6 run --quiet --no-color -e SOURCE="$source" -e VUS="$vus" -e DURATION="$DURATION" \
      -e RESULTS_URL="$RESULTS_URL" -e INTERNAL_TOKEN="$INTERNAL_TOKEN" /loadtest/lookup.js 2>/dev/null
  done
done
