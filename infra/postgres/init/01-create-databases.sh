#!/usr/bin/env bash
# Runs once, when the pgdata volume is empty. After changing it, run `pnpm infra:reset`.
# clearshade_owner runs migrations; clearshade_app is the runtime role (data-only grants in #14).
# clearshade_worker is the check worker's role: its grants are in apps/api/drizzle/0005_ai_check_storage.sql.
# Each bank role can reach only its own database.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$CLEARSHADE_OWNER_PASSWORD" \
  -v app_pw="$CLEARSHADE_APP_PASSWORD" \
  -v worker_pw="$CLEARSHADE_WORKER_PASSWORD" \
  -v bank_a_pw="$BANK_A_DB_PASSWORD" \
  -v bank_b_pw="$BANK_B_DB_PASSWORD" \
  -v bank_c_pw="$BANK_C_DB_PASSWORD" <<'SQL'
CREATE ROLE clearshade_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE clearshade_app LOGIN PASSWORD :'app_pw';
CREATE ROLE clearshade_worker LOGIN PASSWORD :'worker_pw';

CREATE DATABASE clearshade OWNER clearshade_owner;
CREATE DATABASE clearshade_test OWNER clearshade_owner;
REVOKE CONNECT ON DATABASE clearshade FROM PUBLIC;
REVOKE CONNECT ON DATABASE clearshade_test FROM PUBLIC;
GRANT CONNECT ON DATABASE clearshade TO clearshade_app;
GRANT CONNECT ON DATABASE clearshade_test TO clearshade_app;
GRANT CONNECT ON DATABASE clearshade TO clearshade_worker;
GRANT CONNECT ON DATABASE clearshade_test TO clearshade_worker;

CREATE ROLE bank_a LOGIN PASSWORD :'bank_a_pw';
CREATE DATABASE bank_a OWNER bank_a;
REVOKE CONNECT ON DATABASE bank_a FROM PUBLIC;

CREATE ROLE bank_b LOGIN PASSWORD :'bank_b_pw';
CREATE DATABASE bank_b OWNER bank_b;
REVOKE CONNECT ON DATABASE bank_b FROM PUBLIC;

CREATE ROLE bank_c LOGIN PASSWORD :'bank_c_pw';
CREATE DATABASE bank_c OWNER bank_c;
REVOKE CONNECT ON DATABASE bank_c FROM PUBLIC;
SQL
