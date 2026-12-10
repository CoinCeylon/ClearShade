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
| `pnpm --filter @clearshade/api db:migrate` | Applies the migrations that are not yet applied | `DATABASE_MIGRATION_URL` (`clearshade_owner`) |
| `pnpm --filter @clearshade/api db:seed` | The demo's organisations, one user per role, API keys for the bank nodes and the carrier simulator | `DATABASE_URL` (`clearshade_app`) |
| `pnpm --filter @clearshade/api db:generate` | Writes a new migration after `schema.ts` changed. Needs no database | nothing |
| `pnpm --filter @clearshade/api db:studio` | drizzle-kit's table browser | `DATABASE_MIGRATION_URL` |

Two roles (made by `infra/postgres/init`): the owner changes the schema and runs migrations; the API
runs as `clearshade_app`, which can read and write rows and nothing else.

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

Each test file makes a database of its own beside that one and drops it afterwards; the two roles
are made if they are missing. A database whose name does not end in `_test` is never touched.

Without a usable `DATABASE_URL` these tests are skipped and say so on stderr. On CI (`CI` set) they
fail instead, so they cannot be left out there. `turbo.json` in this package passes `DATABASE_URL`
to the test task: turbo does not hand a task any variable that is not declared.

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
