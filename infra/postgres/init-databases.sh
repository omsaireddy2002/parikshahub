#!/bin/sh
# Runs once, when the Postgres volume is first created.
#
# Data ownership is enforced, not just agreed: each service gets its own
# database AND its own login role, and CONNECT is revoked from everyone else.
# A service holding payments credentials cannot even open allocation_db.
#
# Dev-only passwords (equal to the role name) are fine here: this database is
# local and holds generated demo data only.
set -eu

create_db() {
  db="$1"; role="$2"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE $role LOGIN PASSWORD '$role';
CREATE DATABASE $db OWNER $role;
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO $role;
SQL
}

create_db payments_db   payments_svc
create_db allocation_db allocation_svc
create_db scoring_db    scoring_svc
create_db results_db    results_svc
create_db identity_db   identity_svc
create_db notifications_db notifications_svc
# Used only by the automated tests, so they never touch a service's data.
create_db test_db       test_runner
