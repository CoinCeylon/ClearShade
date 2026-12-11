# The worker's platform side (#33)

The Cardano indexer, the confirmation tracker and the job queue. The AI check lives beside it in
`src/checks/`.

| Folder               | What it is                                                                        |
| -------------------- | --------------------------------------------------------------------------------- |
| `src/runtime/`       | Configuration, logger, health server, the queue, the list of jobs, start and stop |
| `src/indexer/`       | The registry and the titles, from the chain into the database, with rollbacks     |
| `src/confirmations/` | `submitted` to `confirmed` or `expired`; `built` and `signed` to `expired`        |
| `src/submit/`        | `tx-submit`: signed transactions go to the node                                   |
| `test/platform/`     | Tests: a real PostgreSQL, a chain in memory (`FakeChain`), pg-boss in two of them |

## Run it

```sh
pnpm --filter @clearshade/worker build
pnpm --filter @clearshade/worker start     # or: dev
```

It reads `DATABASE_URL`, `CARDANO_NETWORK` (`preprod` only), `KOIOS_URL`, `KOIOS_API_TOKEN`,
`CONFIRMATION_DEPTH` (3), `POLL_SECONDS` (20), `ROLLBACK_WINDOW_BLOCKS` (20), `WORKER_HEALTH_PORT`
(4100), `WORKER_HEALTH_HOST` and `LOG_LEVEL`. A wrong value stops it with the variable's name.

**The AI check** runs when `WORKER_DATABASE_URL` is set: a second connection, as the role
`clearshade_worker`, which is the only role that may store a signed report. The check then also
needs `CHECKER_ED25519_SECRET`, `DOCUMENT_ENCRYPTION_KEY` (the API's own, with `DOCUMENT_STORE_DIR`)
and `ANTHROPIC_API_KEY`, and reads `ANTHROPIC_MODEL`, `AI_SERVER_SIDE_FALLBACK` and
`SANCTIONS_MANIFEST_FILE`; one that is missing or wrong stops the worker with its name. Without
`WORKER_DATABASE_URL` the worker says once that it runs no checks (`ai-check-not-configured`), and
a check started through the API then waits in the queue. The indexer and the queue keep to
`DATABASE_URL`: they have no checker key and cannot write a report.

With the check comes its sweep, `ai-check-sweep`, every minute: a check that has been `queued` for
more than a minute is sent to the queue under its own ID as the job's ID. pg-boss keeps one job for
one ID in a queue, so this does nothing for a check that has its job, and queues one that the API
stored and never sent (it stopped between the two). A check is therefore never run twice by it.
The sweep only looks at `queued` checks: one whose job was lost while it was `extracting` is not
found by it.

`GET /healthz` answers 200 while the process is up. `GET /readyz` answers 200 when the database
answers and the queue is started, and says what the indexer covers.

SIGTERM or SIGINT: no new job is taken, the running job finishes, the pool closes, exit 0 (exit 1
after 30 seconds).

## Not yet done, or not yet shown

- **The worker has never run against Koios.** The chain reader's five reads were each run once
  against Preprod by hand; see the API's README, "Chain reader". The indexer itself has not.
- **Title indexing is tested against a chain in memory only.** `deployments/preprod.json` records
  the title validator since 11 December 2026, so the worker indexes titles from its next start.
  With `"title": null` it indexes the registry only and says so once in its log and in `/readyz`
  (`titles: "not-deployed"`).
- **Submission has never reached a node.** `tx-submit` runs every five seconds and hands every
  signed transaction of the platform's transaction service (#32) to the chain provider of
  `@clearshade/cardano`. It is tested with a node that is a function of the test.
- **A transient failure of an on-demand job is retried by pg-boss, and that was not watched on a
  real queue.** `ai-check` waits 30 seconds, then about a minute, between its three runs, which is
  too long for a test. The retry settings are read back from the queue's row, and the three runs
  are tested with a queue in memory.

## The queue's schema

pg-boss keeps its tables in a schema of its own, `pgboss`. The runtime role may not create a
schema, so the worker never installs it: `pnpm --filter @clearshade/api db:migrate` does, as the
owner role, after the migrations (`installJobQueue` in `apps/api/src/db/job-queue.ts`, which runs
pg-boss's own installer and then grants the runtime role the use of the schema, its tables and its
sequences). The worker and the API start pg-boss with `migrate: false`: it checks that the schema
is there and at this release's version, and refuses to start otherwise. After a pg-boss upgrade,
run `db:migrate` before starting the worker.

Rebuilding the queue's indexes needs their owner, so it is turned off here (`reindex: false`).
If the job table ever needs it, the owner runs the statements `getReindexCommands()` of pg-boss
gives. Nobody has needed to yet.

## Add a job

Add one entry to the list in `src/runtime/jobs.ts` (`jobDefinitions`). `registerJobs` creates its
queue and attaches its handler; nothing else changes. Give it `everySeconds` to run it
periodically; leave that out and send it with `queue.send(name, data)`. An on-demand job may give
`retry` (how many more runs after one that threw, and the wait between them), and its handler is
told the job's ID and how many runs came before: `ai-check` is the example.

## Tests

`pnpm --filter @clearshade/worker test`. The tests in `test/platform/` that use a database need
`DATABASE_URL` as the API's database tests do (a superuser connection to a database whose name
ends in `_test`); without it they are skipped with a line on stderr, and on CI that is an error.
No test reaches a network.
