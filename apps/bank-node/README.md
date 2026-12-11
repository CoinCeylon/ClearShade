# @clearshade/bank-node

The service each bank runs for itself: its own database, its own keys and its own Midnight wallet.
Loan data lives here and never on the platform, and the bank's one-time pledge keys are derived
here. One image, three configurations: Bank A (Colombo, lender) on port 4101, Bank B (Colombo) on
4102, Bank C (Hamburg, the importer's bank) on 4103.

Design: [DESIGN §9](../../docs/DESIGN.md#9-bank-node), [§4.3](../../docs/DESIGN.md#43-data-ownership),
[§6.3](../../docs/DESIGN.md#63-private-state-and-witnesses-per-bank-in-the-bank-node) and
[§12.2](../../docs/DESIGN.md#122-keys).

This package holds the base (#30): configuration, database, key manager, Midnight client, platform
client, officer sign-in and health; the financing saga and the signing policy (#31); and the API
the console calls, with roles and the CSRF check (#39); and reconciliation, with the image and
the Compose services for three banks (#40).

## Run one bank

Everything below is for Bank A; use `b` and `c` for the others. Test networks only.

```sh
cp apps/bank-node/.env.example apps/bank-node/.env.bank-a     # then fill it in; the file is git-ignored
pnpm infra:up                                                  # PostgreSQL, proof server, Midnight node and indexer
pnpm --filter @clearshade/bank-node keys:init --bank a         # the root of the one-time keys; never overwrites
pnpm --filter @clearshade/bank-node db:migrate --bank a        # creates the tables in bank_a
pnpm --filter @clearshade/bank-node seed --bank a              # one officer; the password is printed once
pnpm --filter @clearshade/bank-node dev:a                      # http://bank-a.localhost:4101
```

The node also needs the bank's Midnight wallet seed and member secret
([SETUP §5](../../docs/SETUP.md#5-midnight-preview-wallets-11) and
[§8](../../docs/SETUP.md#8-the-financing-registry-on-the-local-midnight-network-12)), the
consortium's pepper, its platform API key, and a deployed registry (`MIDNIGHT_DEPLOYMENT`).

If a variable is missing or wrong, the node prints the variable's name and what it must be and
exits with status 1. If a secret file is missing, is readable by other users or has the wrong
shape, it prints the file's path and exits with status 1. It never prints a value.

| Address                                                            | What it is                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                                     | The process is up. Checks nothing else                                                                                                                                                                                           |
| `GET /readyz`                                                      | 200 when the bank's database, the platform API, Koios, the proof server and the Midnight indexer answer and the wallet is synced; 503 naming the ones that do not. A 200 also reports the wallet's DUST and warns when it is low |
| `GET /api/config`                                                  | The bank's name, theme and roles, for the console. Public                                                                                                                                                                        |
| `POST /api/auth/sign-in`, `POST /api/auth/sign-out`, `GET /api/me` | Officer sign-in and the current session                                                                                                                                                                                          |

The wallet syncs in the background: minutes on a first start, seconds after. Until it has, `/readyz`
answers 503 naming `midnightWallet`; the node already serves the console and reads claims.

## Configuration

`src/config.ts` is the list of every variable, as a zod schema, and `.env.example` in this folder
lists each one with what it is for (a test fails until a new variable is there). Three points
differ from what issue #30 first named:

- Cardano is read through **Koios** (`KOIOS_URL`), as the design and the platform API do. There is
  no Blockfrost variable.
- The console's look is `BANK_THEME` and `BANK_ROLES`, as the console host (#36) reads them.
- `SECRETS_DIR` names the folder; the file names inside it are fixed (below).

## Keys and secrets

| File in `SECRETS_DIR` (`.keys/<bank>/`) | What it is                                       | Made by                                   |
| --------------------------------------- | ------------------------------------------------ | ----------------------------------------- |
| `midnight-wallet.seed`                  | The Midnight wallet's seed                       | `pnpm midnight:wallet new --party <bank>` |
| `member-secret.hex`                     | The Midnight member secret                       | `pnpm midnight:member gen --party <bank>` |
| `pepper.hex`                            | The consortium's shared pepper for shipment keys | Given to each member bank                 |
| `one-time-root.seed`                    | The root of the one-time pledge keys             | `keys:init`                               |

Each is 32 bytes as hexadecimal and must be readable by its owner only (`chmod 600`); the node
checks both at start-up. The platform API key, the private-state password and, for Bank C only,
the Cardano member key have their own paths in the configuration.

**One-time keys.** A pledge is held by a key used once. Key number `i` is the payment key at
`m/1852'/1815'/i'/0/0` under the root. The account level is hardened, so no extended public key
exists that could link two of a bank's loans. The database stores the path and the key hash, never
a key; the private key is derived in memory for one signature and dropped. Every allocation and
every signature writes a row to the audit log. `one-time-root.seed` is never overwritten: every key
the bank has used derives from it, so back it up with the bank's other keys.

**Nothing leaves.** No response, log line, error or audit row holds a seed, a private key, the
member secret, the pepper, a claim secret or a nonce. The key manager has no method that returns
one. As a net under that rule, every log line and every response body is checked against the
secrets the process holds before it goes out, and a test drives the node through its routes and
its error paths and searches everything it sent and wrote.

**What the platform is sent.** A one-time key hash, a claim commitment, a report hash, a date, a
witness, a reason code. The platform client has no method that takes a loan amount, a client
reference or terms, and its request bodies are strict, so a field that is not listed cannot be sent.

## The proof server

The proof server receives the private inputs of every Midnight proof: the bank's member secret,
its claim secrets and the shipment key. **It must run beside the bank node, on a network the bank
controls.** A bank never uses a proof server run by the platform, by another bank or by a public
provider.

`PROOF_SERVER_URL` is this machine by default (`http://127.0.0.1:6300`). For a node in a container,
`PROOF_SERVER_ALLOWED_HOSTS` lists the proof server's host names on the bank's private network. It
is empty by default, takes only names with no dot and private addresses, and the node refuses a
public address in every case.

## The database

`src/db/schema.ts` is the schema; `drizzle/` holds the migrations. Each bank has its own database
and role (`bank_a`, `bank_b`, `bank_c`), and no role can reach another bank's database.

The audit log is append-only. A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on it for every
role, the superuser included, and the role that runs the node has no right to do any of the three.
The role that owns the table could still drop the trigger: in production the node runs as a role
that does not own its tables, and the log is also shipped to a store the bank's operators cannot
change.

After a change to the schema: `pnpm --filter @clearshade/bank-node db:generate`, then commit the
new file in `drizzle/`.

## Officer sign-in

Passwords are stored as argon2id hashes and nothing else; the database refuses any other form.
A session is a random token in a cookie that is `HttpOnly`, `SameSite=Strict` and host-only, with
one name per bank (`cs_bank_a_session`); in production it is also `Secure` and carries the
`__Host-` prefix. The database keeps a keyed hash of the token, never the token. Sign-in answers
an unknown email exactly as it answers a wrong password and does the same work for both, and it
is limited to 5 attempts per email in 15 minutes and 30 per address in 5 minutes.

Open each console on its own host name (`http://bank-a.localhost:4101`), never on plain
`localhost`: browsers do not keep cookies apart by port, so a cookie set for `localhost` would
also be sent to the web app and to the other banks' nodes on this machine. Set `CONSOLE_ORIGIN`
to that address and the node sees to it: a page asked for under any other name is sent there
(308), and sign-in is refused anywhere else, so the session cookie is only ever set for that
host. The API, the health checks and the other banks' nodes are answered under any name.

`GET /api/me` gives the signed-in officer the CSRF token of the session. Every request under `/api`
that is not a `GET` must send it back in `x-csrf-token`, sign-out included; without it the answer
is `403 csrf-failed` and nothing is done. Sign-in is the one exception: there is no session yet.

## The financing saga

The saga is the only link between the two chains, and it protects one rule: **a live pledge
always has a live claim**. It runs each financing case through the eleven steps of
[DESIGN §7.1](../../docs/DESIGN.md#71-financing-saga-run-by-the-lending-banks-node), keeps its
place in the bank's database after every step, and after a crash rebuilds what happened from the
two chains before it does anything else.

| Step                | What happens                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Intake            | A case opens: a financing request from the platform's event feed, or a case from the bank's own loan system. A request seen twice opens nothing                                  |
| 2 Verify            | The bank reads the title from Cardano by its policy token and checks it itself: Active, carrier in the registry, holder, bill commitment, and the AI report's hash and signature |
| 3 Already financed? | The shipment's key is looked up on Midnight. A live claim ends the case with "Already financed by a member bank", and never more                                                 |
| 4 Approval          | The saga waits for an officer, who fixes the amount, the tenor and the collateral method                                                                                         |
| 5 Secrets first     | The claim secret, and for a pledge the nonce and the one-time key, are committed to the database before anything is sent                                                         |
| 6 Claim             | `registerClaim` on Midnight. The step looks at the chain first, so a repeat finds its own claim                                                                                  |
| 7 Pledge request    | The platform is asked to build the Pledge transaction, from public fields only                                                                                                   |
| 8 Signing policy    | The transaction is checked against what the bank approved. Its ID and upper bound are stored before anything is signed                                                           |
| 9 Sign and confirm  | The one-time key signs; the bank watches Cardano itself until 3 confirmations                                                                                                    |
| 10 Compensation     | If the pledge did not happen and cannot happen any more, the claim is given up                                                                                                   |
| 11 Disburse         | The bank's own system is told to pay, once                                                                                                                                       |

A loan is secured by the claim alone or by the claim and a pledge of the title
([DESIGN §7.4](../../docs/DESIGN.md#74-claim-only-loans)). A **claim-only** loan goes from step 6
straight to step 11: it has no one-time key, no nonce and nothing on Cardano.

Until the console exists (#39), a waiting case is approved from the command line:

```sh
pnpm --filter @clearshade/bank-node saga:approve <requestId> --amount 250000.00 --tenor-days 90 --bank a
#   --method claim_and_pledge | claim_only     --currency USD     --client-ref <text>
```

**The signing policy** (`src/policy/signing-policy.ts`) decides whether the one-time key signs.
The platform builds the transaction and is not trusted. The key signs only if the transaction
spends exactly the title the bank verified, returns it to the title address with exactly the
`Pledged` datum the bank encodes itself, carries the `Pledge` redeemer with exactly that pledge,
takes its other inputs and collateral from the fee sponsor and pays change only to it, mints
nothing, withdraws nothing, carries no certificate, names the holder and the one-time key as
its only required signers, is for Preprod, and stops being valid within 10 minutes (a Mode A
release, which three parties sign in turn, within 120; no other action). Any
difference is a refusal with its reasons recorded; nothing is ever fixed up, and no setting
switches a check off. The transaction is decoded by a small strict reader of its own
(`src/chain/tx-decode.ts`): a field it does not know is a refusal.

**Compensation** gives a claim up only when the chain's tip is past the upper bound of every
transaction the saga signed, by a margin of 120 slots, and none of them is on the chain. The tip
is the chain's own; the node's clock is never used for this, because a fast clock would release
a claim while the pledge can still land.

**The release guard** (`src/policy/release-guard.ts`) is the only code that calls `releaseClaim`.
It refuses while a signed Pledge can still land, and while the title is Pledged, or Listed with
a pledge, to the loan's one-time key. A claim that never had a pledge is released when the bank
says the loan is closed.

Cardano is read through Koios (`src/chain/cardano-reader.ts`), never through the platform, and a
title is always found by its policy token.

| Variable              | For                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEE_SPONSOR_ADDRESS` | The platform's fee sponsor. Without it, and until the title contract is in `deployments/preprod.json`, the node lends against the claim alone |
| `ENFORCE_ROUNDING`    | `week` (default): `enforceable_after` is rounded up to a week. `hour` is taken only with `DEMO_MODE=true`                                     |

## The console API

Everything the console (`apps/bank-console`) calls is under `/api` on the bank's own node, and
described in [`openapi.json`](openapi.json) (OpenAPI 3.1; a signed-in officer also gets it from
`GET /api/docs`). After a change to a route, write the file again; a test fails while it is stale:

```sh
pnpm --filter @clearshade/bank-node openapi
```

**The console and the node are held together by a test.** The console's requests, and the schemas
it reads the answers with, are plain functions without React in
`apps/bank-console/src/api/contract/`. `test/console-contract.test.ts` imports them and runs a
loan through two nodes with them, from sign-in to sign-out, behind a small browser that keeps
cookies as a browser does. An answer the console's schema refuses fails there; so does a call of
the console that is left out or meets no route. `test/console-session.test.ts` does the same for
sign-in, the cookie and the CSRF token while the node serves the console's page. The console's
own stand-in (`apps/bank-console/dev/`) is driven by the same functions in the console's tests,
so the node, the stand-in and the console cannot drift apart unseen.

To see the console on the real node in a browser, with no network and no keys:

```sh
pnpm turbo run build --filter=@clearshade/bank-console --filter=@clearshade/bank-node
DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<database> \
  pnpm --filter @clearshade/bank-node console:preview
```

It starts Bank A on `http://bank-a.localhost:4101` and Bank C on `http://bank-c.localhost:4103`
and prints two test officers. The node's own code is real for everything a browser touches
(pages, sign-in, cookie, roles, CSRF, every route, the saga, the signing policy, reconciliation,
a PostgreSQL database). The chains, the platform and the Midnight wallet are the stand-ins of the
node's tests, so nothing leaves the machine; `test/console-preview.ts` says exactly what is what.
It makes two throwaway databases on that server and drops them on Ctrl+C.

Every route under `/api` declares who may call it, and the node does not start with one that does
not:

| Access        | Who                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `public`      | Anyone: the console's configuration, sign-in, sign-out, `GET /api/me`, and Bank C's demo faucet         |
| `officer`     | A signed-in officer: the inbox, due diligence, the portfolio, claims, listings, sagas                   |
| `approver`    | A signed-in officer with the role `approver`: every decision and every transaction the bank signs       |
| `peer`        | Another bank's node, by an HMAC-SHA-256 under the secret the two banks share (`PEER_SECRETS_FILE`)      |
| `loan_system` | The bank's own loan system, by its API key (`LOAN_SYSTEM_API_KEY_FILE`). Without the key, no such route |

- **Audit.** Every call that is not a `GET` writes one audit row, with the officer, the route
  pattern, the status and the transaction hash when there is one. The row never holds a body.
- **Idempotency.** A decision or a signature is sent with an `Idempotency-Key`. The same key from
  the same officer with the same body gets the first answer again and does nothing twice; with
  another body it is refused (`409 idempotency-key-reused`).
- **Signing.** A transaction the platform built is decoded and checked against the bank's own
  records by the signing policy before the bank's key touches it. A refusal is a `409` that names
  the checks that failed, and nothing is signed. There is no demo setting that passes `Enforce`
  before `enforceable_after`.
- **What stays here.** Amounts, clients, tenor and terms are in the bank's database and in answers
  to the bank's own officers. The platform is sent the title, the one-time key, the claim
  commitment and, for a bank-confirmed sale, the hash of the terms; for an atomic swap it is sent
  the bank's share of the price, which the listing on chain shows to everyone. The terms of a
  bank-confirmed sale go from the lender's node to the importer's bank's node. That bank's officers
  see the price, the share and the account to pay, never the loan or the client, and no screen
  names the bank that lent. The member secret, claim secrets, nonces, key derivation paths and the
  pepper are in no answer at all.
- **Renewing a claim.** `POST /api/claims/{id}/renew` moves a claim's expiry with the registry's
  `renewClaim` circuit, for an approver. The registry's own record and block time decide what is
  possible: the claim must be live there, the new expiry later than the present one and within one
  year of registration. The node rounds the date up to a whole week, so that the expiry does not
  show the tenor, and answers with the expiry it set. A claim whose loan is closed is not renewed:
  it is released.
- **Releasing a pledge on early repayment.** `POST /api/loans/{id}/release-pledge`, for an
  approver, asks the platform for the `ReleasePledge` of the loan's title, checks it with the
  signing policy (the title returns to Active with the same holder, the loan's one-time key is the
  only required signer, ten minutes at most) and signs it with that key. When the transaction is
  confirmed the loan is marked repaid and its claim is released through the release guard, which
  reads for itself that the key no longer holds the pledge. A listed title is refused: its listing
  is cancelled first. Demo mode changes nothing here.
- **TODO: the repayment notice to core banking.** The core-banking client (`src/core-banking.ts`)
  has one call, `disburse`. It has no call that tells the bank's own system a loan was repaid, so
  none is made when a pledge is released. Add one to the client and call it where the loan is
  marked repaid (`onConfirmed` in `src/console/flow.ts`).

## Reconciliation

Every ten minutes, give or take a tenth, the node compares its own books with the two chains
(`src/reconcile/`, #40). It also runs a few seconds after an event in the platform's feed that the
saga does not act on itself, after one of the node's own transactions lands, and when an approver
asks (`POST /api/reconcile`). One run at a time for each bank: a Postgres advisory lock makes a
second run step aside. Each run leaves a row in `reconciliation_runs` with counts and reason
codes, never an amount or a client.

A claim's time is Midnight's latest block time and a pledge's time is the time of Cardano's tip;
the node's own clock only tells how long a case has been waiting. What a run does:

- **Renews a claim** that expires within 14 days while the loan still needs it (the title is
  pledged to the loan's key, or the loan is active or enforced). The new expiry is 30 days later,
  rounded up to a whole week so that it does not show the tenor, and never past the registry's
  lifetime cap. At the cap the run raises a critical alert instead; it warns 30 days before.
  A claim that has expired is never registered again by the job.
- **Closes a loan a sale repaid.** When the title is `Active`, held by the buyer of the bank's
  atomic-swap listing, and the transaction that moved it paid tUSD-D to the loan's one-time key,
  the loan becomes `repaid`, the claim is given up through the release guard, and the tokens are
  burnt where they were paid. The platform builds the burn; the signing policy checks it against
  what the chain shows at that key before the one-time key signs.
- **Gives up a claim nothing needs**, through the release guard, which reads Cardano again and
  refuses while the title is pledged to the bank's key.
- **Raises alerts**: a pledge with no live claim, a loan with no claim, a loan whose pledge is
  gone, a claim no loan needs, a pledge on one of the bank's keys that no loan explains, a loan
  that can be enforced, a claim near or at the cap, a renewal that did not go through. One alert
  for each condition however many runs see it; it resolves itself when the condition is gone.
  `GET /api/alerts` lists the live ones and `POST /api/alerts/{id}/ack` records that an officer
  has seen one.

A renewal is the registry's `renewClaim` circuit, called through the bank's Midnight wallet. While
that wallet is still syncing, or when the call fails, a renewal that falls due raises the critical
alert `renewal_failed`; the next run tries again and the alert resolves itself. When the outcome
of a renewal was not seen, the registry is read, and a renewal it shows is recorded.

One part waits for other work and is tested with a stand-in only: looking for pledges on the
bank's keys that no loan explains needs a reader of every title on Cardano, which the Koios reader
does not have.

## Three banks on one machine

One image, three configurations. Each bank has its own env file, database, keys and Midnight
private state; the consoles are on `http://bank-a.localhost:4101`, `http://bank-b.localhost:4102`
and `http://bank-c.localhost:4103`.

```sh
pnpm onboard:bank --bank a          # and b, c: what each node needs under .keys/; safe to repeat
pnpm infra:up && pnpm banks:up      # Docker: builds infra/bank-node.Dockerfile, starts the three
pnpm banks:dev                      # or without Docker: three processes, node --env-file=.env.bank-<x>
```

`pnpm onboard:bank` makes the bank's member secret if there is none, records its audit tag for the
consortium, copies the consortium's pepper, and writes the secret the bank's node shares with each
other bank's node (`--peers compose` when the nodes reach each other by service name). It never
overwrites or prints a secret, and a second run changes nothing. Three steps need a network and
are listed as `todo` with the command for each: the member tree on Midnight (`pnpm
deploy:midnight`), Bank C in the registry on Cardano (`pnpm registry:update`) and the bank's
platform API key.

Under Compose (`infra/docker-compose.banks.yml`, profile `banks`) every port is published on
`127.0.0.1` only, the keys are mounted read-only, each bank has a named volume for its Midnight
private state, and the three reach the one proof server by its service name. The image keeps the
repository's layout under `/app`, so the relative paths of an env file mean the same as with
`pnpm banks:dev`; the node runs as the unprivileged user `node`, and nothing secret is in the
image (`.dockerignore` keeps `.keys/`, `.env*` and `.data/` out of the build).

## Tests

```sh
pnpm --filter @clearshade/bank-node test
```

Nothing real is contacted: the platform is a fake server, the Midnight wallet a fake over the
contract simulator, and the readiness checks are passed in. The tests that need PostgreSQL (the
audit log, key allocation, sign-in, the search for secrets) run when `DATABASE_URL` names a server
they may create databases on; each test file makes and drops its own. Without it they are skipped,
and on CI that is a failure:

```sh
docker run -d --name bank-node-test-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:16.16
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm --filter @clearshade/bank-node test
docker rm -f bank-node-test-pg
```

`src/midnight/sdk.ts`, the few lines that open the real wallet, is the one file these tests do not
run: it needs a node, an indexer and a proof server. The integration tests of `packages/midnight`
run the same calls against the local network.

## Demo limits

- Claim secrets and nonces are kept in the bank's database, and the wallet seed, the member secret
  and the one-time key root are files on disk. In production they belong under a KMS or a hardware
  security module, and the node asks it to sign.
- Each bank keeps its own Midnight private-state directory (`PRIVATE_STATE_DIR`). Back it up with
  the bank's database: without both, the bank cannot prove that a claim is its own, and so cannot
  release it.
- The three banks of the demo share one proof server (`pnpm banks:up`). It sees the private inputs
  of every proof, so here it sees those of all three banks. That is acceptable only because the
  demo runs on one machine. In production each bank runs its own, on a network it controls.
- The sign-in limit is kept in memory, per process. It is enough for one node per bank; several
  nodes behind a balancer need a shared store.
