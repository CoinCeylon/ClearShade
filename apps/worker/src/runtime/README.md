# The worker's platform side (#33)

The Cardano indexer, the confirmation tracker and the job queue. The AI check lives beside it in
`src/checks/`.

| Folder               | What it is                                                                         |
| -------------------- | ---------------------------------------------------------------------------------- |
| `src/runtime/`       | Configuration, logger, health server, the queue, the list of jobs, start and stop  |
| `src/indexer/`       | The registry and the titles, from the chain into the database, with rollbacks      |
| `src/confirmations/` | `submitted` to `confirmed` or `expired`; `built` and `signed` to `expired`         |
| `test/platform/`     | Tests: a real PostgreSQL, a chain in memory (`FakeChain`), pg-boss in one of them  |

## Run it

```sh
pnpm --filter @clearshade/worker build
pnpm --filter @clearshade/worker start     # or: dev
```

It reads `DATABASE_URL`, `CARDANO_NETWORK` (`preprod` only), `KOIOS_URL`, `KOIOS_API_TOKEN`,
`CONFIRMATION_DEPTH` (3), `POLL_SECONDS` (20), `ROLLBACK_WINDOW_BLOCKS` (20), `WORKER_HEALTH_PORT`
(4100), `WORKER_HEALTH_HOST` and `LOG_LEVEL`. A wrong value stops it with the variable's name.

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
- **`tx-submit` is not registered.** It calls `submitTransaction(id)` of the transaction service
  (#32), which does not exist yet.
- **pg-boss makes its own schema (`pgboss`) when it first starts**, which the runtime database role
  is not allowed to do. Until someone decides who installs it, the first start has to be made with
  a role that may create a schema, or the schema installed beforehand from
  `getConstructionPlans()` of pg-boss.

## Add a job

Add one entry to the list in `src/runtime/jobs.ts` (`jobDefinitions`). `registerJobs` creates its
queue and attaches its handler; nothing else changes. Give it `everySeconds` to run it
periodically; leave that out and send it with `queue.send(name, data)`.

## Tests

`pnpm --filter @clearshade/worker test`. The tests in `test/platform/` that use a database need
`DATABASE_URL` as the API's database tests do (a superuser connection to a database whose name
ends in `_test`); without it they are skipped with a line on stderr, and on CI that is an error.
No test reaches a network.
