# @clearshade/api

The platform API (Fastify). This package is the skeleton every endpoint is built on: checked
configuration, redacted JSON logs with request IDs, RFC 9457 problem details, OpenAPI 3.1 at `/docs`,
health and readiness endpoints, security headers, CORS, a body limit and a clean shutdown.

Design: [DESIGN §8](../../docs/DESIGN.md#8-platform-api-and-services) and
[§13](../../docs/DESIGN.md#13-production-readiness). Reference: [docs/API.md](../../docs/API.md).

## Run it

```sh
cp .env.example .env                      # at the repository root; replace every <placeholder>
pnpm infra:up                             # PostgreSQL, proof server, Midnight node and indexer
pnpm --filter @clearshade/api dev         # http://127.0.0.1:4000, restarts on change
```

| Address        | What it is                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /healthz` | The process is up. Checks nothing else                                                                          |
| `GET /readyz`  | 200 when the database, Koios, the proof server and the Midnight indexer answer; 503 naming the ones that do not |
| `GET /docs`    | Swagger UI. `GET /docs/json` is the OpenAPI 3.1 document                                                        |
| `GET /v1/ping` | The example route                                                                                               |

`pnpm --filter @clearshade/api build` then `start` runs the compiled server. `test` needs no
network. Apart from the database tests (below), it needs no database either: the readiness checks
and the pool are passed in, and the tests pass fakes.

## Configuration

`src/config.ts` is the list of every variable the API reads, as a zod schema. The values come from
the environment only; `dev` and `start` load the repository's `.env` into it when the file exists.

If a variable is missing or wrong, the server prints the variable's name and what it must be, and
exits with status 1. It never prints a value. To add a variable: add it to `Env` and to the
`EXPECTED` text in `src/config.ts`, and to `.env.example` at the repository root (a test fails
until it is there).

Test networks only: `KOIOS_URL` is refused if it points at Koios mainnet.

## Add a route

1. Copy `src/routes/v1/ping.ts`. A route file is a plugin; register it with one line in
   `src/routes/v1/index.ts`.
2. In `schema`, give a zod schema for everything the route reads (`params`, `querystring`, `body`)
   and for every response. Use `z.strictObject` so an unknown member is refused. The handler's
   `request.params`, `request.query` and `request.body` are typed from these.
3. Give it `tags` (one tag; a new tag is added to `API_TAGS` in `src/plugins/openapi.ts`) and a
   `summary`, and `.describe(...)` each response schema. The OpenAPI document and `docs/API.md` are
   made from these.
4. List its error statuses with `...problemResponses(400, 404)`. A 500 is always included.
5. To fail, throw a `ProblemError` from `src/errors.ts`: `throw notFound("No title has this ID.")`.
   The `detail` goes to the caller, so it must never hold a secret or an upstream error. Anything
   else that is thrown becomes a 500 with a fixed text; its stack goes to the log only.
6. Read configuration and dependencies from `app.config` and `app.deps`. A new dependency is a new
   field on `AppDeps` in `src/app.ts`, given a value in `src/server.ts` and a fake in
   `test/helpers.ts`.
7. To name a schema in the OpenAPI document, so that it is written once and referenced, call
   `nameSchema(Schema, "Name")` from `src/plugins/openapi.ts`.

Test a route with `app.inject(...)`; `test/helpers.ts` builds an app with fake dependencies and
checks problem documents (`expectProblem`).

## Database

PostgreSQL, through Drizzle. `src/db/schema.ts` is the schema (DESIGN §8.6); the SQL migrations in
`drizzle/` are generated from it and committed.

| Command | What it does | Connects as |
| --- | --- | --- |
| `pnpm --filter @clearshade/api db:migrate` | Applies the migrations that are not yet applied, then installs or updates the job queue's schema (`pgboss`) | `DATABASE_MIGRATION_URL` (`clearshade_owner`) |
| `pnpm --filter @clearshade/api db:seed` | The demo's organisations, one user per role, API keys for the bank nodes and the carrier simulator | `DATABASE_URL` (`clearshade_app`) |
| `pnpm --filter @clearshade/api db:generate` | Writes a new migration after `schema.ts` changed. Needs no database | nothing |
| `pnpm --filter @clearshade/api db:studio` | drizzle-kit's table browser | `DATABASE_MIGRATION_URL` |

Three roles (made by `infra/postgres/init`): the owner changes the schema and runs migrations; the
API runs as `clearshade_app`, which can read and write rows and nothing else; the check worker runs
as `clearshade_worker`, which reaches the AI check's tables only (see "Documents and the AI check").

The seed can be run again at any time and changes nothing the second time. A new API key is printed
once and stored only as its SHA-256; a password is stored only as an argon2id hash. Passwords come
from `SEED_DEMO_PASSWORD`, or one is made up and printed once. `-- --reset-passwords` gives existing
users the password again; `-- --rotate-keys` replaces every seeded key. Put what the seed prints in
your own `.env` or the bank nodes' env files. Never commit it.

What this database never holds: a loan amount, tenor, rate or client. `financing_requests` has no
such column, and `listings` takes amounts only for an atomic swap, whose terms are public on Cardano
(a CHECK constraint refuses them for a bank-confirmed sale). `audit_log` is append-only: a trigger
refuses UPDATE, DELETE and TRUNCATE for every role.

To change the schema: edit `schema.ts`, run `db:generate`, read the SQL it wrote, commit both. A test
fails while the two differ. A migration that adds a table should state the runtime role's grants,
as `drizzle/0001_audit_log_append_only.sql` does.

Other packages import the schema and client as `@clearshade/api/db`.

### Database tests

The tests in `test/db` need a real PostgreSQL 16. They read `DATABASE_URL`, which must be a
**superuser** connection to a database whose name ends in `_test`, as the CI service gives:

```sh
DATABASE_URL=postgres://postgres:<password>@127.0.0.1:5432/clearshade_test pnpm --filter @clearshade/api test
```

Each test file makes a database of its own beside that one and drops it afterwards; the three roles
are made if they are missing. A database whose name does not end in `_test` is never touched.

Without a usable `DATABASE_URL` these tests are skipped and say so on stderr. On CI (`CI` set) they
fail instead, so they cannot be left out there. `turbo.json` in this package passes `DATABASE_URL`
to the test task: turbo does not hand a task any variable that is not declared.

## Sign-in and access

`src/plugins/auth.ts` puts every `/v1` request through the same steps, in this order: rate limit,
who is calling, CSRF, the role check, and (on routes that ask for it) the idempotency key. The parts
are in `src/auth/`.

| Caller | How it proves itself | Checked by |
| --- | --- | --- |
| A person | `POST /v1/auth/sign-in` with email and password, then the `cs_session` cookie | `sessions.ts` |
| A system (bank node, carrier's system) | `Authorization: Bearer cs_test_xxxxxxxx` | `api-keys.ts` |
| Nobody | no credentials | the caller is `public` |

- **Passwords** are stored as argon2id hashes. Sign-in answers the same 401 for an unknown email, a
  wrong password and a disabled user.
- **Sessions.** The cookie is `HttpOnly`, `SameSite=Strict`, `Secure` (unless `COOKIE_SECURE=false`,
  which production refuses), `Path=/`, no `Domain`. Its value is a random token; the database holds
  only the token's SHA-256. A session ends after 8 hours, after 2 hours without a request, or at
  sign-out. The token is never put in a body or in web storage.
- **CSRF.** A cookie request that changes something must come from `WEB_ORIGIN` (the `Origin`
  header) and carry `X-CSRF-Token`, which the web app reads from `GET /v1/auth/session`. Sign-in
  checks the origin. API-key requests are exempt.
- **API keys** are shown once, by `POST /v1/api-keys`, and stored as their SHA-256 with their first
  12 characters. A revoked or expired key gets the same 401 as an unknown one. Test networks only:
  every key starts `cs_test_`.
- **Roles.** `src/auth/rbac.ts` is the matrix of DESIGN §8.3. Every `/v1` route declares
  `config: { permission: "…" }`; the API does not start if one does not. An API key also needs the
  permission among its scopes. A refusal is a 403 and an entry in `audit_log`.
- **Rate limits** (`rate-limit.ts`): 300 a minute per caller; sign-in 20 a minute per address and 5
  per address and email; 20 refused API keys a minute per address. Over a limit: 429 with
  `Retry-After`. The counters are in this process's memory: they start again after a restart and are
  not shared between instances, which is enough for one instance.
- **Idempotency.** A route with `config: { idempotent: true }` needs an `Idempotency-Key` header.
  The same key and request get the first answer again (`Idempotent-Replayed: true`); the same key
  with another request gets 422; a key whose first request is still running gets 409. Keys belong
  to their caller and last 24 hours.
- **Audit.** `audit(request, action, target, outcome, details)` from `src/auth/audit.ts` writes to
  the append-only `audit_log`. It refuses a detail that looks like a secret.
- **Demo mode.** With `DEMO_MODE=true` only, `GET /v1/auth/demo-users` and
  `POST /v1/auth/demo-sign-in` exist, for the seeded demo users. Otherwise both are a 404.

The browser must reach the API on the **same site** as the web app, or it will not send a
`SameSite=Strict` cookie: with the web app on `http://localhost:3000`, use
`http://localhost:4000` for the API, not `http://127.0.0.1:4000`.

To add a protected route: give it a permission from `rbac.ts` (add one there, and to the test that
copies DESIGN §8.3, if it is new). Checks that need the object ("the holder of this title", "a key
of my organisation") belong in the handler; `request.principal` says who is calling. Give a route
that builds, signs or submits a transaction `idempotent: true`.

## Event feed

`GET /v1/events?after=<cursor>&limit=<1..500>` gives the caller's organisation its events, oldest
first: `{ data: [{ cursor, type, occurredAt, titleId, data }], nextCursor }`. The organisation comes
from the session or the API key (scope `events:read`); no parameter names another. A cursor is
opaque; send back `nextCursor`, which is always usable: after an empty page it is the cursor that
was sent (null if none was).

Rows are written only by `appendEvent(tx, event)` from `src/events/append.ts`, exported to the
worker as `@clearshade/api/events`. It must run inside the transaction that makes the change it
reports. It does two things:

- **Order.** It takes `pg_advisory_xact_lock(hashtext('events'))`, so writers commit in ID order and
  a poller never skips a row.
- **Privacy.** It refuses a row whose data has a field that names an amount, a price, a rate, a
  salt, a bill number or a lender, a value that contains any title's salt or the event's title's
  bill number, or the name of a bank. `check.completed` has one form: `{ checkId, titleId, outcome }`.
  `financing_request.received` is the one event that carries a bill number and its salt
  (`{ request: FinancingRequestShared, report: { canonical, signature } }`), and it is accepted only
  when its audience is the bank the request was addressed to.

The runtime role can insert into `events` and read it, and cannot update or delete (migration 0004).

## Chain reader

`src/chain/reader.ts` is the one interface through which the platform reads Cardano: `tip`,
`policyAssets`, `scriptUtxos`, `assetTxs`, `txUtxos` and `tx`. The worker imports it as
`@clearshade/api/chain`; custody's two reads are built from it in `src/chain/custody-reader.ts`.

`src/chain/koios.ts` implements it over Koios's REST interface. It was written from Koios's
published interface and is tested against hand-written answers in `test/chain/koios-hand-written/`
(see the README there). No test opens a connection: the HTTP client is passed in.

**Each of its reads was run once against Preprod, by hand, on 11 December 2026**, on the deployed
title validator. The field names held and the datums decoded. One fault was found and corrected:
`tx_info` sends an inline datum's bytes only when the request sets `_bytecode: true`. Paging past
1,000 rows and the retries have not been seen against Koios, and the worker's indexer has not run
against it.

## Titles and transactions

`POST /v1/titles` (carrier, multipart `data` + `document`), `GET /v1/titles`, `GET /v1/titles/{id}`,
`POST /v1/titles/{id}/transfer`, `POST /v1/titles/{id}/pledge-transactions` (bank node),
`GET /v1/transactions/{id}`, `POST /v1/transactions/{id}/witnesses`, `GET /v1/bl-lookup` and
`POST /v1/financing-requests/{id}/decline` (bank node). The code is in `src/titles/`,
`src/transactions/` and `src/sponsor/`.

How one action goes (`src/titles/actions.ts`):

1. One fee output and one collateral output of the fee sponsor are reserved under a database lock
   (`pg_advisory_xact_lock(hashtext('fee-sponsor'))`); they stay reserved while the transaction's
   row is `built`, `signed` or `submitted`. With none free the answer is 503
   `sponsor-pool-exhausted`.
2. The builder of `@clearshade/cardano` builds the transaction, valid for **ten minutes**. Not the
   builders' default of thirty: custody refuses a transaction that outlives its 15-minute intent.
3. For each key the platform holds, a custody intent is recorded from the request and the chain,
   never from the built transaction.
4. The transaction is stored (`transactions`) with its signers: `custody`, `external` or `sponsor`.
5. `finalise`: once every outside witness is in, custody signs for its keys, then the fee sponsor
   signs **last**, behind its own policy (`src/sponsor/sponsor.ts`). The row becomes `signed`.
6. The worker's `tx-submit` job submits the stored body with the stored witnesses.

The stored body is never re-encoded (`src/transactions/tx-bytes.ts` copies its bytes), a caller
sends witness sets and never a transaction, and a validity window is never extended: an expired
transaction is built again.

To run these endpoints the server needs `FEE_SPONSOR_SKEY_FILE` (the key file `pnpm keys:generate`
writes for the role `fee-sponsor`, for example `.keys/preprod/fee-sponsor.json`; the path only) and
`CUSTODY_MASTER_KEY`. Without both they answer 503. The key file is read once at start and its
content never leaves the signer.

**Not yet shown on a chain:** every test builds and "submits" on the builders' chain in memory. No
transaction of this API has been sent to Preprod.

**Not built yet:** the surrender endpoints (the table `surrender_requests` exists), `sponsor:split`,
the low-balance alert, and the list, buy, cancel, release and enforce endpoints of #43.

## Custody (demo)

`src/custody/` holds the carrier's and the exporter's Cardano keys and signs only what an approved
**intent** allows (DESIGN §8.4, threats T15 and T23). It is demo custody: production uses a cloud
KMS or HSM, or the users' own wallets.

| Step | What happens | Where |
| --- | --- | --- |
| A key is made | 32 random bytes become an Ed25519 key. It is sealed with a data key of its own (AES-256-GCM), and the data key is wrapped with the master key. Only the key's ID and key hash are returned | `keystore.ts` |
| An intent is recorded | From the user's approved request, or for a pledge from the open financing request, and from the title as the chain has it now, custody works out the one transaction the action allows | `intents.ts` |
| A transaction is checked | It is decoded from its own bytes and compared with the intent: inputs, outputs, datum, mint, signers, validity. Anything else is refused with a code | `tx-decoder.ts`, `policy.ts` |
| It is signed | The intent is marked used, the key is decrypted for this one signature, and the hash of the body's own bytes is signed | `sign.ts` |

The rest of the API uses `custody/index.ts` and nothing behind it, and no file outside the folder
reads the `custody_keys` table; `test/custody/boundary.test.ts` holds both. There is no function,
route or log line that returns a key.

**Configuration.** `CUSTODY_MASTER_KEY` is exactly 32 random bytes in base64, and
`CUSTODY_MASTER_KEY_VERSION` a whole number (1). The API starts without the key; with a key that is
set and malformed it does not. `db:seed` makes the two demo keys when the key is set, and
`pnpm --filter @clearshade/api custody:key-hash -- --org demo-ocean-line` prints the carrier's key
hash for the registry datum. Keep the master key in `.env` and in the team's password manager:
losing it loses the carrier key (a registry update) and the exporter's titles. The demo reset must
not delete `custody_keys`.

**What is refused.** A transaction is signed only if all of this holds: the intent exists, is
approved, has not expired and names this key; test network; the title's UTxO is spent and every
other input, and all collateral, is the fee sponsor's (never a custody key's, never a second
title); exactly one title output, at the title script's own address, with only the title token,
at least the same ADA and exactly the expected datum; every other output pays the fee sponsor; the
mint is exactly what the action needs; the validity window is finite and ends no later than the
intent allows (10 minutes for a pledge); the required signers are exactly the expected set; no
withdrawals, certificates, governance fields, auxiliary data or unknown fields; the redeemers are
the ones the action needs; the fee is at most 5 ADA. Every signature and every refusal is a row in
`audit_log`, with hashes and a reason code.

**Clearing keys from memory: what it does and does not do.** A decrypted key exists as a 32-byte
seed in a `Buffer`, as the data key in another `Buffer`, and for a moment as a PKCS #8 `Buffer`
handed to Node. All three are overwritten with zeros in a `finally` block as soon as the signature
is made, also when something throws. That shortens the time the bytes sit in this process's
memory. It does not remove every copy: Node's `KeyObject` holds the key inside OpenSSL until it is
garbage-collected, and neither V8 nor OpenSSL promises that freed memory is wiped; the operating
system may have written pages to swap or to a core dump; and the master key itself stays in the
process for as long as it runs, because every signature needs it. Someone who can read this
process's memory can get the keys. A KMS or HSM, where the key never enters the process, is the
real answer, and the `KeyWrapper` interface is where it plugs in.

## Documents and the AI check

The API takes the exporter's trade documents, starts a check and serves its result. It never reads a
document, never calls a model, never decides an outcome and never signs: `apps/worker` does those
(issues #41, #42 and #60).

| Route | Who | What it does |
| --- | --- | --- |
| `POST /v1/titles/{id}/documents?type=…` | the exporter that holds the title | Stores one PDF, sealed. 201 with `documentId` and `sha256` |
| `POST /v1/titles/{id}/checks` | the exporter that holds the title | Starts a check on the latest document of each type. 202 with `checkId` |
| `GET /v1/checks/{id}` | the exporter that ran it; a bank that exporter sent a financing request referencing it | The status and, once completed, the signed report |
| `GET /v1/checker-key` | anyone | The checker's public key, for display |

- **Upload.** The request body is the file itself, with `Content-Type: application/pdf`; `type` is
  `invoice`, `packing_list`, `bill_of_lading` or `lc_terms`, and `filename` is optional. There is no
  multipart form. A body over 10 MiB is a 413 before it is read; any other content type, or bytes
  that do not begin `%PDF-`, is a 415. 20 uploads a minute per caller.
- **Storage.** Each file is sealed with AES-256-GCM under `DOCUMENT_ENCRYPTION_KEY` (exactly 32
  bytes in base64, with `DOCUMENT_ENCRYPTION_KEY_VERSION`) and bound to its document ID, title, type
  and hash, so a file put in another's place does not open. `DOCUMENT_STORE_DIR` holds ciphertext
  only, at `<first two characters>/<documentId>.sealed`. The key must not be the custody master key:
  the API refuses to start if the two are equal. Without the key, uploads answer 503.
- **Who holds a title.** An organisation holds a title when its custody key for holding titles has
  the title's holder key hash (`src/checks/holder.ts`). For anyone else the title does not exist:
  404, and an `access.denied` row in `audit_log`.
- **Starting a check.** Needs all four types, uploaded by the caller's organisation; otherwise 422
  `documents-missing`, with one entry in `errors` per missing type. The check and the documents it
  was started on are stored, and its ID goes to the worker's queue (`AppDeps.checkQueue`). A signed
  report is never replaced: to check again, start another check.
- **Reading a check.** `extraction` in the answer is not covered by the signature and says so
  (`signed: false`): how each document read, text that addressed its reader, and `hiddenText`, text
  that is in the file and cannot be seen on the page. A bank's key needs the `check:read` scope and
  a financing request of that bank that references the check. Everyone else gets 404, never 403.
- **The checker key.** The API has the public key only (`CHECKER_PUBLIC_KEY`, 64 hexadecimal
  characters; 404 when it is not set). The secret half is read by the worker and by nothing here.
  A verifier pins the public key in its own configuration and does not take it from this route.

**Who may write what** (`drizzle/0005_ai_check_storage.sql` and
`drizzle/0006_check_worker_title_facts_and_events.sql`, tested in `test/db/ai-check-storage.test.ts`):

| Table | `clearshade_app` (the API) | `clearshade_worker` (the check worker) |
| --- | --- | --- |
| `ai_checks` | reads; makes a queued check; may mark one failed | reads; writes the status, the extraction and the signed report |
| `ai_check_documents` | reads; adds the list once | reads |
| `documents` | reads and writes | reads |
| `ai_extraction_cache`, `ai_page_cache` | nothing | reads, adds and replaces entries |
| `titles` | as before | reads five columns, for R11: `title_id`, `status`, `datum`, `bl_details`, `doc_salt`. Never the bill number or its salt |
| `organisations` | as before | nothing |
| `events` | reads and adds | adds a row; reads nothing of the feed |
| everything else | as before | nothing |

A completed check is a whole signed report: a CHECK constraint refuses one with a part missing, and
a trigger refuses any UPDATE of it for every role, the owner included. Both caches hold text of
trade documents, so every entry is sealed under the document key and bound to its cache key; an
entry that does not open is treated as absent, never believed.

**The queue.** A new check is one job, `ai-check`, on pg-boss in the same database
(`src/checks/queue.ts`): the job carries the check's ID and nothing else, and the queue runs it
again twice after a transient failure. The API only sends; the worker's runtime takes the job
(`apps/worker/src/runtime/jobs.ts`). pg-boss's schema is installed by `db:migrate`; where it is
not, a check is refused with 503 and marked `failed` (`not-queued`), never left waiting.

The job's own ID is the check's ID, and a queue holds one job for one ID, so a check has at most
one job whoever sends it. The check is stored first and queued second: if the API stops between
the two, the check is `queued` with no job. The worker's sweep (`apps/worker/src/checks/sweep.ts`,
every minute) sends the job of any check that has been `queued` for more than a minute; for a
check that has its job already, that send does nothing.

**The event.** When a report is stored, the exporter that ran the check gets `check.completed` in
`GET /v1/events`: the check's ID, the title's ID and the outcome, and nothing else. The worker
appends it through `appendEvent` (`src/events/append.ts`) in the transaction that stores the
report, so there is no report without its event and no event without its report.
`check.completed` is a closed event: `appendEvent` accepts it only if the check exists and is
completed, is a check of that title, has that outcome, and was run by the organisation the event is
addressed to. Its data can therefore say only what the check's own row says, and it is not
searched for salts and bill numbers as other events are. That is what lets the worker's role do
without the right to read them.

**The title's facts.** Rule R11 compares the uploaded bill of lading with the carrier's vessel and
voyage (`titles.bl_details`) and with the document commitment of the title's datum as the indexer
read it from the chain (`titles.datum`). A title the indexer has not read yet has no commitment:
the job is tried again, and after its last run the check is `failed`, never decided on a guess.

The bank rule reads `financing_requests` through `FinancingRequestLookup` (`src/checks/ports.ts`);
the routes that create those rows come with #43.

The tests in `test/checks` run the worker's own code (`apps/worker/src`) against the test database
as `clearshade_worker`, with the worker's fixture PDFs and a model that answers from hand-written
files. No model is called. The whole path, from the route through pg-boss and the worker's runtime
to the report and the event, is in the worker's package
(`apps/worker/test/platform/ai-check.test.ts`): the runtime imports the API as a built package,
which the API's own tests cannot do.

## Financing requests and the B/L lookup

The exporter asks one member bank for finance; that bank's node hears of it through the event feed
and nobody else does (issue #43, items 1 to 4; DESIGN §7.1).

| Route | Who | What it does |
| --- | --- | --- |
| `POST /v1/financing-requests` | the exporter | Asks one bank, against a title it holds or against an uploaded invoice. 201 with `id` |
| `GET /v1/financing-requests/{id}` | the exporter that asked; the bank that was asked | The status and, for the bank, what was shared |
| `POST /v1/financing-requests/{id}/decline` | the bank that was asked | Declines with a reason code |
| `GET /v1/bl-lookup?carrierCode=…&blNumber=…` | a bank's node | The title issued for a carrier's bill, by exact number |

- **No amount.** A request has no amount, tenor, rate or client: the body refuses such a field, and
  `financing_requests` has no column for one. The loan's terms exist only in the bank's node.
- **Two forms.** `instrument: "title"` names a title the exporter holds, active as the indexer last
  read it, and a completed check of that title. `instrument: "invoice"` names an invoice the
  exporter uploaded, the carrier's code and the bill number, and no title. Both need
  `consent: true`.
- **Who is told.** The bank must be a bank organisation with a working bank-node key. It gets
  `financing_request.received`, which `appendEvent` accepts for the addressed bank only. For a
  title the event's data is `{ request, report }`: `FinancingRequestShared` and the signed report
  (`SharedReport`), which is what the bank node's intake parses. For an invoice it is
  `{ request }` (`InvoiceFinancingRequestShared`): the bill, and no salt. The schemas are in
  `@clearshade/shared`, and the bank node reads the feed with the same ones.
- **The bill number and its salt** go to the addressed bank and nowhere else: not to another bank
  (404, the same as for a request that does not exist), not to a log, an audit detail or an error.
  The bank's own read of the request gives them again while the request is open, accepted or
  pledged, and each such read is a row `financing_request.shared` in `audit_log`.
- **Declining.** The bank posts `{ reasonCode }`: `already_financed`, `verification_failed` or
  `declined`. The platform is never told why in words, and not whether the reason was the bank's
  credit decision. The exporter gets `financing_request.declined` with the request's ID and the code.
- **Pledged.** A request becomes `pledged` when the Pledge built for it is confirmed. The chain
  names a one-time key, not the request, so the link is the custody intent consumed for that
  transaction. `markRequestPledged` in `src/financing/status.ts` runs from the confirmation tracker.
- **The lookup** is for bank keys with the scope `bl:lookup`. The carrier code is upper-cased and
  the bill number normalised as it was at issue (`normaliseBlNumber`), so "cs-dol 000123" finds
  "CS-DOL-000123". Exact match only. It answers `{ matches: [{ titleId }] }` and nothing else of a
  title; an unknown carrier and an unknown bill get the same 404, `bl-not-found`. 30 calls a
  minute for each key, then 429. Each call is an audit row with the carrier's code, the SHA-256 of
  the normalised bill number and the number of matches; the bill number is in the query string,
  which no log line holds.

`GET /v1/financing-requests` lists the caller's requests, newest first. The exporter's answer
names the bank and the bill number. A bank's answer does not: the bill number stays on
`GET /v1/financing-requests/{id}`, which is audited. The list of banks for the picker
(`GET /v1/banks`) is not on this API yet.

## Logs

One JSON line per request: `requestId`, `method`, the route pattern (`/v1/titles/:id`, never the
raw address), `statusCode`, `durationMs`. No headers, no bodies, no query strings.

`src/logging.ts` lists the field names that are replaced with `[redacted]` if a log call passes
them: passwords, tokens, API keys, cookies, key material, the pepper, salts, bill numbers, document
content, amounts. Redaction reaches the top level of a logged object and one level below it, not
deeper, so log named fields, not whole objects:

```ts
request.log.info({ titleId, status }, "title issued"); // not: request.log.info({ body: request.body })
```

A caller may send `x-request-id` (8 to 64 letters, digits or hyphens). It is used for the request,
echoed on the response and put in every problem document; send the same ID on to a bank node.

## Errors

Every error is `application/problem+json` and parses with `ProblemDetails` from
`@clearshade/shared`:

```json
{
  "type": "urn:clearshade:problem:validation-error",
  "title": "The request is not valid",
  "status": 400,
  "errors": [{ "path": "consignee.name", "message": "Too small: expected string to have >=1 characters" }],
  "instance": "/v1/titles",
  "requestId": "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c"
}
```

A field of the body is named by its path (`consignee.name`, `containers.1`). A field elsewhere says
where it is (`querystring.limit`, `params.id`).

## Security

- Headers from `@fastify/helmet`. API answers carry `default-src 'none'; frame-ancestors 'none'`;
  the Swagger UI pages have their own policy, which allows their own files and nothing else. HSTS
  is sent in production only.
- CORS allows one origin, `WEB_ORIGIN`, with credentials. No other origin gets an allow header.
- JSON bodies are limited to 1 MiB. An upload route sets its own `bodyLimit`.
- Behind a reverse proxy, set Fastify's `trustProxy` to that proxy's address before per-IP rate
  limits are added (#15), or every request appears to come from the proxy.

## Shutdown

On `SIGINT` or `SIGTERM` the server stops accepting connections, lets requests in flight finish,
ends the database pool and exits 0. After 10 seconds it exits 1 instead. On Windows only Ctrl+C
(`SIGINT`) is delivered.
