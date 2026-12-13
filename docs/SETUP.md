# Setup

**New to the project? Start with [RUN.md](RUN.md).** It is the step-by-step guide from an empty machine to the whole system running, with every `.env` value, the keys, Docker, the prover keys and the three bank nodes. This page is the reference behind it: the tools in detail, Windows and WSL, creating wallets and keys for a new consortium, and deploying the contracts.

ClearShade runs on **test networks only** (Cardano Preprod, Midnight Preview, local networks). Never commit `.env`, keys, seed phrases or API keys.

## 1. Tools

| Tool | Version | Why |
| --- | --- | --- |
| Node.js | 22 (22.12 or later), not 23 or 24 | The Midnight toolchain fails on 23 and is untested on 24. `.nvmrc` says 22 |
| pnpm | 10, via Corepack | Pinned by `packageManager` in `package.json` |
| Docker Desktop | Current, WSL 2 backend | Postgres, the Midnight proof server and the local networks |
| gitleaks | 8.30.1 | Pre-commit secret scan; commits are blocked without it |
| Compact | CLI 0.5.3, toolchain 0.37.0 | Midnight contract (#11, #12). Linux or WSL 2 only |
| Aiken | 1.1.24 | Cardano validators (#7) |

### Windows

The TypeScript apps run on Windows. The Midnight contract (Compact) runs only on Linux, so Midnight work happens in WSL 2.

1. **WSL 2 with Ubuntu** (admin PowerShell): `wsl --install -d Ubuntu`, then `wsl --set-default-version 2`.
2. **WSL memory:** proof generation is memory-hungry. Create `%UserProfile%\.wslconfig`:
   ```ini
   [wsl2]
   memory=8GB
   ```
   Then run `wsl --shutdown` so it applies.
3. **Docker Desktop:** Settings, General: "Use the WSL 2 based engine". Settings, Resources, WSL integration: enable Ubuntu.
4. **Node 22 with fnm** (keeps any other Node version you have):
   ```powershell
   winget install Schniz.fnm
   fnm install 22
   corepack enable
   ```
   To switch to Node 22 automatically in this folder, add fnm to your PowerShell profile once, then open a new terminal:
   ```powershell
   Add-Content $PROFILE 'fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression'
   ```
5. **gitleaks:** `winget install Gitleaks.Gitleaks -e --version 8.30.1`. Open a new terminal afterwards so it is on the PATH.

### Inside WSL (Ubuntu), for Midnight work

- Clone the repository into the Linux file system (`~/src/clearshade`), **not** under `/mnt/c` or `/mnt/d`: it is slow there and file watching fails.
- Node 22 with nvm: `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/master/install.sh | bash`, then `nvm install 22` and `corepack enable`.
- gitleaks 8.30.1: download `gitleaks_8.30.1_linux_x64.tar.gz` from the gitleaks GitHub releases, check it against `gitleaks_8.30.1_checksums.txt`, and put the binary in `~/.local/bin`.
- Do not share one checkout or `node_modules` between Windows and WSL: native modules break. Keep one checkout per environment.
- If `pnpm install` stalls or times out inside WSL, download fewer packages at once: `corepack pnpm install --network-concurrency 4 --fetch-timeout 300000 --fetch-retries 5`.
- Compact CLI 0.5.3, from its own release (the docs' `latest` link moves):
  ```bash
  curl --proto '=https' --tlsv1.2 -LsSf https://github.com/midnightntwrk/compact/releases/download/compact-v0.5.3/compact-installer.sh | sh
  source ~/.bashrc
  compact update 0.37.0
  compact --version          # 0.5.3
  compact compile --version  # 0.37.0
  ```
- Low on space on C:? WSL and Docker keep their disks there by default. Move Ubuntu with `wsl --shutdown`, then `wsl --manage Ubuntu --move D:\WSL\Ubuntu`; move Docker's in Docker Desktop, Settings, Resources, Advanced, "Disk image location". Docker can report "failed to move WSL disk" although the move worked: check the setting and the file before deleting anything.

## 2. First run

`pnpm setup` checks that Node is 22.12 or later, installs dependencies, starts Docker Compose, and migrates and seeds the platform database. The first time, if `.env` does not exist, it copies `.env.example` and stops: the passwords in that file have to be filled in by hand (`openssl rand -base64 24`), and then `pnpm setup` is run again. It does not request faucet funds and it does not open a wallet.

The same steps by hand:

```bash
cp .env.example .env
```

Fill in the passwords and secrets as [RUN.md step 4](RUN.md#step-4-fill-in-env) lists them. Use hexadecimal for database passwords (`node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`): base64 can contain `/`, `+` and `=`, which break the database URLs.

```bash
pnpm install
pnpm infra:up      # Postgres, proof server, local Midnight node and indexer; waits until healthy
pnpm build && pnpm test
```

### Local services

| Service | Address (127.0.0.1 only) | Notes |
| --- | --- | --- |
| PostgreSQL 16.16 | `127.0.0.1:5432`, or `POSTGRES_PORT` | Databases `clearshade`, `clearshade_test`, `bank_a`, `bank_b`, `bank_c` |
| Midnight proof server 9.0.2 | `http://127.0.0.1:6300` | Sees private inputs: never expose it |
| Midnight node (network ID `undeployed`) | `http://127.0.0.1:9944` | Chain lives in the container; `infra:down` starts a fresh chain |
| Midnight indexer | `http://127.0.0.1:8088/api/v4/graphql` | WebSocket: `ws://127.0.0.1:8088/api/v4/graphql/ws` |
| Yaci DevKit 0.12.0 (optional) | Store API `127.0.0.1:8080`, viewer `127.0.0.1:5173` | `pnpm infra:cardano-local` |

### Infra commands

| Command | What it does |
| --- | --- |
| `pnpm infra:up` | Starts the default services and checks each one from the host (180 s timeout) |
| `pnpm infra:status` | `docker compose ps` plus the same checks |
| `pnpm infra:logs [service]` | Last 200 log lines |
| `pnpm infra:down` | Stops everything (data volumes kept) |
| `pnpm infra:reset` | Deletes all local data and starts again (asks first; `--yes` skips the question) |
| `pnpm infra:cardano-local` | Starts Yaci DevKit and creates a local Cardano devnet node |

### The bank console, without a bank node set up

The bank console (`apps/bank-console`) is served by each bank node ([§10](#10-a-bank-node-30)). There are two ways to see it without setting a node up.

**On the real node's code, with stand-ins for the chains** (`apps/bank-node/test/console-preview.ts`): pages, sign-in, the cookie, roles, the CSRF check, every route, the saga and a PostgreSQL database are the node's own; the two chains, the platform and the Midnight wallet are the stand-ins of the node's tests, so nothing leaves the machine. It needs a PostgreSQL server on this machine whose user may create databases, and makes and drops two throwaway databases:

```bash
pnpm turbo run build --filter=@clearshade/bank-console --filter=@clearshade/bank-node
DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<database> pnpm --filter @clearshade/bank-node console:preview
```

It serves Bank A on `http://bank-a.localhost:4101` and Bank C on `http://bank-c.localhost:4103`, and prints two test officers and their password.

**On the console's own stand-in** (`apps/bank-console/dev/`), for work on the screens: three stand-in nodes serve the console with the real security headers and one fictional officer each, held in memory. It needs no database. The same calls and schemas that test the real node test the stand-in, so the two cannot drift apart:

```bash
pnpm turbo run build --filter=@clearshade/bank-console
pnpm --filter @clearshade/bank-console stand-in
```

| Bank | Address | Officer |
| --- | --- | --- |
| Bank A (Colombo), lender | `http://bank-a.localhost:4101` | `officer@bank-a.example` |
| Bank B (Colombo), lender | `http://bank-b.localhost:4102` | `officer@bank-b.example` |
| Bank C (Hamburg), importer's bank | `http://bank-c.localhost:4103` | `officer@bank-c.example` |

The passwords are made afresh on every start and printed once in that terminal; nothing is stored. Use the `bank-x.localhost` names, not `localhost` or `127.0.0.1` (the stand-in sends you to the right name): browsers do not keep cookies apart by port. Chrome, Edge and Firefox resolve `*.localhost` without any setup (checked in Chrome). If another browser cannot find the names, add the three to your hosts file, pointing at `127.0.0.1`.

## 3. Troubleshooting

| Problem | Fix |
| --- | --- |
| `port is already allocated` or `bind: ... forbidden by its access permissions` on 5432 | A native PostgreSQL (for example the `postgresql-x64-17` Windows service) already uses 5432. Set `POSTGRES_PORT=5433` in `.env` and use port 5433 in the database URLs |
| Port 6300, 8088 or 9944 in use | Stop the other program using it |
| Databases or roles missing | The init script runs only on an empty volume. Run `pnpm infra:reset` |
| `the role clearshade_worker does not exist` from `db:migrate` | The database was made before the check worker had a role of its own. Run `pnpm infra:reset` (with `CLEARSHADE_WORKER_PASSWORD` set in `.env`), or make the role once as the superuser: `CREATE ROLE clearshade_worker LOGIN PASSWORD '…'; GRANT CONNECT ON DATABASE clearshade TO clearshade_worker;` |
| The worker stops with `pg-boss is not installed` or `pg-boss database requires migrations`, or starting a check answers 503 | The job queue's schema (`pgboss`) is installed by the owner role, not by the worker. Run `pnpm --filter @clearshade/api db:migrate`, which applies the migrations and then installs or updates it |
| `required variable ... is missing` | A password is empty in `.env` |
| `bad interpreter` or `\r` errors in shell scripts | CRLF line endings. The repository forces LF (`.gitattributes`); run `git add --renormalize .` and check out again |
| Docker Desktop: "initializing Inference manager ... The file cannot be accessed by the system" | Quit Docker Desktop, delete `%LOCALAPPDATA%\Docker\run\dockerInference` and `userAnalyticsOtlpHttp.sock` (or restart Windows), then start Docker Desktop again |
| Commit blocked: "gitleaks is not installed" | Install gitleaks 8.30.1 and open a new terminal |
| `ERR_PNPM_UNSUPPORTED_ENGINE` | Wrong Node version: `fnm use 22` (Windows) or `nvm use 22` (WSL) |
| Proof server slow or killed | Give WSL more memory in `.wslconfig` |

## 4. Cardano Preprod wallets (#10)

Test networks only. Every key lives in `.keys/<network>/`, which git ignores; the scripts refuse to write a key if it is not ignored, and never print a mnemonic. Never paste a mnemonic anywhere, and never use these keys on mainnet.

The chain is reached through Koios (`https://preprod.koios.rest/api/v1`), which needs no account. A free Koios token in `KOIOS_API_TOKEN` only raises the request limits. Blockfrost is not used: it took no new accounts after 1 December 2026 and closes Preprod on 30 December 2026.

1. **Create the wallets**, one per role (DESIGN §12.2):
   ```powershell
   corepack pnpm keys:generate --network preprod
   ```
   It writes `.keys/preprod/<role>.json` for `deployer`, `fee-sponsor`, `admin-1`, `admin-2`, `admin-3`, `carrier` and `bank-c-member`, and prints each address and key hash. Running it again keeps existing files. The `carrier` key is temporary until custody (#16) generates its own; swap it in with a registry update and delete the file. The importer is never generated here: they use Lace or Eternl with their own Preprod wallet.
2. **Fund the deployer and the fee sponsor** from the Cardano Preprod faucet (https://docs.cardano.org/cardano-testnets/tools/faucet), one request per address; the faucet limits how often you may ask. Other roles need no ADA: the sponsor pays their fees. The deploy locks roughly 15 to 80 tADA per reference script, plus fees.
   The faucet limits requests and its network dropdown may default to Preview, whose addresses look the same as Preprod ones. If only one role got tADA, move some to the other:
   ```powershell
   corepack pnpm cardano:send --network preprod --from fee-sponsor --to deployer --ada 1000
   ```
3. **Check the balances:**
   ```powershell
   corepack pnpm cardano:balances
   ```
4. **Deploy** the registry and the tUSD-D policy, and write `deployments/preprod.json` (committed):
   ```powershell
   corepack pnpm deploy:cardano --network preprod
   ```
   A second run submits nothing and prints "already deployed" with explorer links. If a validator changed since it was deployed, it stops with the freeze message (#26). `--only registry` or `--only deposit` deploys one part.
5. **Update the registry** with a threshold of admin signatures (2 of 3). Start from the registry as it is on the chain now, which writes it to a file in the shape the update takes, `{ "version", "carriers": [{ "keyHash", "code" }], "banks", "admins", "threshold" }`:
   ```powershell
   corepack pnpm registry:show registry-v2.json
   ```
   Change what you need in that file and add 1 to `version`. A carrier's key hash comes from `corepack pnpm --filter @clearshade/api custody:key-hash -- --org <organisation slug>` (the demo carrier is `demo-ocean-line`). Then:
   ```powershell
   corepack pnpm registry:update --network preprod --datum registry-v2.json --admin admin-1 --admin admin-2
   ```
   `--dry-run` builds and evaluates without submitting. With fewer admin signatures than the threshold, evaluation fails and nothing is submitted.

For local runs, `--network devnet` uses the Yaci DevKit (`pnpm infra:cardano-local`): the deploy tops the deployer up from the local faucet, and writes `deployments/devnet.json`, which git ignores.

## 5. Midnight Preview wallets (#11)

Test networks only. One headless wallet per party: `bank-a`, `bank-b`, `bank-c` and `consortium` (the deployer and Midnight admin, #27, and the reserve when a faucet limit bites). Each seed is 32 random bytes in `.keys/<party>/midnight-wallet.seed`, which git ignores; the script refuses to write a seed that git would not ignore, never overwrites one, and never prints one. The wallet runs on Windows or in WSL; only the Compact compiler needs WSL.

| Preview | Address |
| --- | --- |
| Node | `https://rpc.preview.midnight.network` |
| Indexer | `https://indexer.preview.midnight.network/api/v4/graphql` (WebSocket `wss://indexer.preview.midnight.network/api/v4/graphql/ws`) |
| Faucet (tNIGHT) | `https://faucet.preview.midnight.network/` |
| Proof server | Local only: `docker run --rm -p 127.0.0.1:6300:6300 midnightntwrk/proof-server:9.0.2`, or `pnpm infra:up` |

`--network preview` uses these addresses. The `MIDNIGHT_*` variables in `.env` override them only when `MIDNIGHT_NETWORK_ID=preview`, so a `.env` set up for the local network never points Preview at localhost.

1. **Create the seeds**, one party at a time:
   ```powershell
   corepack pnpm midnight:wallet new --party bank-a
   ```
2. **Sync and print each address** (all wallets at once, in parallel):
   ```powershell
   corepack pnpm midnight:wallet info --network preview
   ```
   The first sync on Preview can take tens of minutes, mostly to process DUST history. The synced state is saved in `.keys/<party>/wallet-state/` and the next run syncs only the gap. Run this first, while you do the faucet, so the later steps are quick. A state from another chain (Preview was reset on 7 November 2026) is detected and thrown away.
3. **Fund `consortium` only** with tNIGHT at the faucet. The faucet has a captcha (a person does this, never a script) and allows one request a day, so the other wallets get their share from `consortium` in step 6.
4. **Register its tNIGHT for DUST** (Midnight fees are paid in DUST, which registered tNIGHT generates over time):
   ```powershell
   corepack pnpm midnight:wallet register-dust --network preview --party consortium
   ```
5. **Wait until `consortium` has DUST**: `info --party consortium` shows it growing. A transfer's fee is paid in DUST by the sender.
6. **Send each bank a share in one transaction**, for example a quarter of what the faucet gave (`--night` is the amount for each `--to`):
   ```powershell
   corepack pnpm midnight:wallet send --network preview --from consortium --to bank-a --to bank-b --to bank-c --night 1250
   ```
   `--from` and `--to` take our own parties only, so tNIGHT never leaves our four wallets.
7. **Register everything** (all wallets in parallel, including the change `consortium` got back; a wallet with nothing to register is skipped):
   ```powershell
   corepack pnpm midnight:wallet register-dust --network preview
   ```
   A first registration pays its own fee from the DUST its tNIGHT has generated so far; the script waits for that when it is not yet enough.
8. **Check** with `info --network preview`. Each wallet shows `status ready` once it holds tNIGHT, every output is registered, and its DUST reaches 60 (the amount the official examples wait for before a deploy; `MIDNIGHT_MIN_DUST` changes it). DUST generated is proportional to tNIGHT held, so a wallet with a larger share is ready sooner.

Measured on Preview, 10 December 2026:

| Party | First sync | DUST after registering | Time until DUST is usable |
| --- | --- | --- | --- |
| consortium (5000 tNIGHT from the faucet) | 18 min (a dropped DUST connection; see below) | 6.86 DUST about 1 minute after registering | Enough for a transfer fee within a minute |
| bank-a (7500 tNIGHT in a follow-up `info` check) | First attempt timed out. A separate retry finished in about 30 min | 538.050740 DUST after three outputs were registered in Preview block `479540` | Ready on the next `info` check |
| bank-b (1250 tNIGHT from consortium) | 65 s | 79.684101 DUST in a follow-up `info` check | Reached the 60 DUST readiness threshold |
| bank-c (1250 tNIGHT from consortium) | First attempt timed out. A separate retry finished in about 30 min | 79.880292 DUST after one output was registered in Preview block `479544` | Ready on the next `info` check |

The Preview indexer showed that `consortium` had spent its earlier NIGHT outputs. After it was funded from Bank A, `info --network preview` showed all three banks ready and `consortium` generating DUST with 1250 tNIGHT. A second check confirmed `consortium` was ready at 60.783117 DUST.

First sync times vary with the amount of DUST history to scan. If a wallet stops advancing for 4 minutes or reaches the 30-minute limit, the script attempts to save its progress and restart it, up to 3 attempts in total. The `RPC-CORE … disconnected` and `Wallet.Sync` lines are node library messages. Rising sync counters mean the wallet is still processing history.

### Do not use

These are out of date for ledger 9, Compact 0.37 and Midnight.js 6, or not part of the pinned stack:

- `example-counter`, `example-bboard`, `create-mn-app`, `midnight-mcp`
- `@meshsdk/midnight-*`
- Midnight.js 5 (`@midnight-ntwrk/midnight-js-*`; the current packages are `@midnightntwrk/midnight-js-*` 6.0.0)
- Compact toolchains older than 0.37.0
- Agent skills that teach the old stack, such as `mzf11125/midnight_agent_skills` (Preprod, testnet-02, Midnight.js 5)

The reference is `midnightntwrk/midnight-examples` at commit `e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc` (Midnight.js 6.0.0, wallet SDK 2.0.1, proof server 9.0.2), the commit `infra/docker-compose.yml` copies.

Verified on Ubuntu under WSL 2 on 10 December 2026. `compact --version` reported `0.5.3` and `compact compile --version` reported `0.37.0 (60d8bf030 2026-12-01)`. At the pinned examples commit, both contracts compiled with `npm run compile`, and `npm run test:sim` passed 46 tests for `voting` and 75 for `zk-loan`, including the attestation API tests. These results cover the in-memory suites. The proof server on `127.0.0.1:6300` returned `status: ok` from `/health`.

## 6. Still to write (#51)

- Installing Aiken 1.1.24.
- Clean-machine timings.

The AI keys, the seed data and starting from scratch are in [RUN.md](RUN.md) (steps 4f, 8 and "Start again from scratch"); the deploy scripts are in §4, §8 and §11 below.

## 7. AI checker key (#42)

The AI check signs each report with an Ed25519 key (DESIGN §12.2). The key is a 32-byte seed that only the worker reads; a report is verified with its public half.

1. **Create the key**:
   ```powershell
   corepack pnpm checker:key
   ```
   It writes the seed to `.keys/checker/checker-ed25519.seed` (git-ignored, file mode 600) and prints the public key. The seed is never printed. Running it again keeps the existing key and prints its public key again.
2. **Give the worker the seed**: copy the one line of that file into `.env` as `CHECKER_ED25519_SECRET`. The worker refuses to start with a missing or malformed value, or with a placeholder whose bytes are all the same.
3. **Publish the public key**: set `CHECKER_PUBLIC_KEY` for the API (it serves it at `GET /v1/checker-key`, for display) and in each bank node's own configuration, and `NEXT_PUBLIC_CHECKER_PUBLIC_KEY` for the web app's verify page. A bank node verifies reports against the key it was configured with, never against one fetched from the platform.

Never commit the seed and never paste it anywhere. Replacing the key makes earlier reports fail verification against the new public key; key rotation is not built.

## 8. The financing registry on the local Midnight network (#12)

Test networks only. The contract is `contracts/midnight/financing_registry.compact`; its compiled output is committed in `contracts/midnight/managed/financing_registry/`, so the tests run without the compiler:

```bash
pnpm --filter @clearshade/financing-registry test
```

To deploy it on the local network (network ID `undeployed`) and call it:

1. **Start the local services:** `pnpm infra:up` (node, indexer and proof server; see [§2](#2-first-run)).
2. **Write the prover keys.** They are not in git (90 MB for the five circuits), and the proof server needs them, on the local network and on Preview alike: a bank node cannot register a claim without them. This needs the Compact toolchain 0.37.0 ([RUN.md step 10](RUN.md#step-10-get-the-midnight-prover-keys) shows it from WSL on a Windows checkout):
   ```bash
   pnpm --filter @clearshade/financing-registry compact
   git status --short contracts/midnight/managed   # must print nothing: the committed files do not change
   ```
   The committed manifest (`compiler/contract-manifest.json`) holds the SHA-256 of every file, the prover keys included. The deploy script checks the folder against it and stops if a file is missing or differs.
3. **Create the secrets**, once. Each is 32 random bytes in `.keys/`, which git ignores; the script never overwrites one and never prints one:
   ```bash
   pnpm midnight:member gen --party consortium   # .keys/consortium/admin-secret.hex
   pnpm midnight:member gen --party bank-a       # .keys/bank-a/member-secret.hex
   pnpm midnight:member gen --party bank-b
   ```
4. **Deploy and onboard the two banks:**
   ```bash
   pnpm deploy:midnight --network undeployed
   ```
   It pays with the wallet the local node funds at genesis (the one the official examples use), deploys with a lifetime cap of 365 days, adds the leaves of `bank-a` and `bank-b`, and writes `deployments/midnight-undeployed.json`. Git ignores that file: `pnpm infra:down` or `infra:reset` starts a new chain, and the next run deploys again. Run twice on one chain, it keeps the contract and adds only leaves that are missing.
5. **Smoke run:**
   ```bash
   pnpm midnight:smoke --network undeployed
   ```
   A run that went well prints six steps and ends with `SMOKE OK`. The transaction IDs and block numbers below are placeholders:
   ```text
   unit       registered_at in milliseconds refused (registered_at_in_future): block time is in seconds
   register   bank-a registered a claim  tx <id>  block <n>
   indexer    shows the claim (registered_at <seconds>, expires_at <seconds>)
   refusal    bank-b refused on the same key (already_financed)
   release    bank-a released the claim  tx <id>  block <n>
   indexer    shows the key free again

   SMOKE OK: register, refusal, release
   ```
   Any other outcome is an error and exit code 1. A claim the run registered is released before it stops.

`pnpm midnight:smoke` and `pnpm midnight:warm` take `--network preview` as well; see below.

### On Midnight Preview (#27)

Preview is deployed once, by the consortium, and the record is committed. A person runs these; nothing below is run by CI.

1. **The same preparation as above**, steps 1 to 3, with a member secret for all three banks (`pnpm midnight:member gen --party bank-c` as well). Only the proof server of `pnpm infra:up` is used: the node and the indexer are Preview's.
2. **The consortium's wallet** holds tNIGHT and has DUST ([§5](#5-midnight-preview-wallets-11)). It pays for the deployment and for adding each bank.
3. **A password for the consortium's private-state store**, in a file only you can read. The store (`.data/consortium/midnight-private-state/`) holds the signing key of the deployed contract, and nothing else holds it: back up the folder and the password together.
   ```bash
   openssl rand -base64 24 > .keys/consortium/private-state-password && chmod 600 .keys/consortium/private-state-password
   ```
4. **Deploy and onboard the three banks:**
   ```bash
   pnpm deploy:midnight --network preview
   ```
   It deploys with a lifetime cap of 365 days, adds the leaves of `bank-a`, `bank-b` and `bank-c`, prints each transaction with its link on the Midnight explorer, and writes `deployments/midnight-preview.json`. The record is written as soon as the contract is deployed, before any bank is added, so a run that stops half way is simply run again. Run again when everything is done, it sends nothing and changes no file. If the indexer does not show the recorded contract it stops: it never deploys a second registry on its own.
5. **Commit `deployments/midnight-preview.json`.** It holds the address, the deploy transaction, the compiler versions and the member count; no bank's name, leaf or index.
6. **Smoke run:** `pnpm midnight:smoke --network preview`. The consortium's wallet pays the fees unless `--payer bank-a` names another party's; the claims are `bank-a`'s and `bank-b`'s by their member secrets.

The same run keeps the consortium's own records, in files git ignores (`scripts/src/lib/consortium-records.ts` is the one place that reads and writes them, and `pnpm onboard:bank` uses it too):

| File | Holds |
| --- | --- |
| `.keys/consortium/audit-tags.json` | Each bank's audit tag, by party: `{ "bank-a": "<64 hex>" }`. Never publish a tag: whoever holds one can tell which claims are that bank's |
| `.keys/consortium/members.json` | Each bank's leaf and its index in Preview's member tree, by party: `{ "bank-a": { "leaf": "<64 hex>", "index": 0 } }`. The local network's tree is in `members-undeployed.json` |
| `.keys/consortium/audit-log.jsonl` | One line for each audit of a claim |

### The auditor's check of a claim (#27)

For the consortium auditor only, under consortium rules ([DESIGN §6.5](DESIGN.md#65-expiry-griefing-and-audit)). The shipment key comes from the member bank that raises the dispute.

```bash
pnpm audit:claim --network preview --key <64 hex characters>
```

It reads the claim from the indexer and sends no transaction. It tests each audit tag the consortium holds against the claim's audit commitment and prints the bank that registered it, or `no member matches`, and adds the result with the time to the audit log. A tag is used only if it hashes to the leaf recorded for its bank; any other is printed as `FLAGGED` and takes no part. The tag of a removed member is kept, so its old claims can still be attributed. No tag is ever printed.

After a change to the `.compact` file, run step 2 again and commit `contracts/midnight/managed/` with it: the tests run against the committed output, and CI compiles the source separately.

### The TypeScript package and the proof server's first proof (#29)

`packages/midnight` is what the scripts above, and later the bank nodes, call the registry through. It has four entries:

| Import | For | Needs |
| --- | --- | --- |
| `@clearshade/midnight` | Reading: `createClaimsReader` (`readClaim`, `checkShipment`, `latestBlockTime`), `isActive`, the network presets, the typed errors, `checkMidnight` for a health check | The indexer's URL. No wallet, no proof server, no secret. This entry cannot reach the witnesses or the private state, so the platform may import it |
| `@clearshade/midnight/registry` | Calling: `deployRegistry`, `joinRegistry`, and a client with `registerClaim`, `renewClaim`, `releaseClaim`, `addMember`, `removeMember` | The caller's member or admin secret and each claim secret, as arguments |
| `@clearshade/midnight/midnight-js` | The Midnight.js 6 transport: providers, private-state store, proving and submitting | A funded wallet, the local proof server, the prover keys |
| `@clearshade/midnight/wallet` | Opening and syncing a wallet from its seed, saving its synced state, DUST registration (`openWallet`, `openAndSync`, `walletStatus`). Shared by the scripts and the bank node | The wallet's seed. Only this entry is given one, and neither the reader nor the registry client can reach it |

`@clearshade/midnight/testing` is the same registry with no network, backed by the contract simulator, for other packages' tests.

Its unit tests need nothing but `pnpm install`:

```bash
pnpm --filter @clearshade/midnight test
```

Its integration tests need steps 1 and 2 above (the local services and the prover keys). They deploy their own contract with random secrets and keep nothing:

```bash
pnpm --filter @clearshade/midnight test:integration
```

The first proof after the proof server starts is slow, because the server loads each circuit's prover key on first use. Before a demo, after step 4:

```bash
pnpm midnight:warm --network undeployed
```

It registers a claim on a random key as `bank-a`, releases it at once, and prints how long each call took.

## 9. Sanctions snapshot (#59)

Rule R12 screens the party and vessel names of a check against a snapshot of sanctions lists kept as a file on the worker's machine. Nothing is downloaded at run time and no name leaves the machine. A potential match is for a person to review; it never fails a check by itself. This is a demonstration of screening, not compliance advice.

- **For tests and the demo** the repository holds a made-up list in `apps/worker/data/sanctions/fictional/`. No entry in it is a real person, organisation or ship. Set `SANCTIONS_MANIFEST_FILE` to its `manifest.json` (the value in `.env.example`). A report screened against it states its lists version as `fictional-2026-12-01`, so it cannot be taken for a report screened against real lists.
- **Without `SANCTIONS_MANIFEST_FILE`** nothing is screened: R12 answers "not screened", the report says `not_screened`, and no check passes.
- **A real snapshot** is built by hand, never by the worker:
  1. Read the terms of use of each source and note what they allow. Download the OFAC SDN list as its delimited files (`sdn.csv` and `alt.csv`) and the UN Security Council consolidated list as XML from the official sites.
  2. Run:
     ```powershell
     corepack pnpm sanctions:snapshot --retrieved 2026-12-01 --terms "what the terms allow, and who checked" --ofac-sdn sdn.csv --ofac-alt alt.csv --ofac-url <where sdn.csv came from> --un consolidated.xml --un-url <where it came from>
     ```
     It writes `snapshot-<date>.json.gz` and `manifest.json` (source URLs, retrieval date, SHA-256 of each raw file and of the snapshot, the terms-of-use note) to `apps/worker/data/sanctions/`, and prints counts and hashes, never a name. A file that is not laid out as it expects stops it.
  3. Point `SANCTIONS_MANIFEST_FILE` at that `manifest.json`. Commit the snapshot only if every source's terms allow redistribution and it is under about 5 MB.

The two file layouts the script reads were written from the published descriptions and tested on made-up files only: check its counts against the official figures the first time it is run on real files. When the snapshot is more than 30 days old the worker has the alert `sanctions-snapshot-stale` to log.

## 10. A bank node (#30)

Each bank runs its own node (`apps/bank-node`) with its own database, keys and Midnight wallet. The steps, the variables and the secret files are in [apps/bank-node/README.md](../apps/bank-node/README.md). In short, for Bank A:

```bash
cp apps/bank-node/.env.example apps/bank-node/.env.bank-a   # then fill it in; git-ignored
pnpm --filter @clearshade/bank-node keys:init --bank a       # .keys/bank-a/one-time-root.seed; never overwrites
pnpm --filter @clearshade/bank-node db:migrate --bank a
pnpm --filter @clearshade/bank-node seed --bank a            # one officer; the password is printed once
pnpm --filter @clearshade/bank-node dev:a                    # http://bank-a.localhost:4101
```

It needs the bank's Midnight wallet seed (section 5), its member secret and a deployed registry (section 8), the consortium's pepper in `.keys/bank-a/pepper.hex`, and the bank's platform API key in `.keys/bank-a/platform-api-key` (printed once by the platform's `db:seed`). Set `CHECKER_PUBLIC_KEY` to the platform's checker key, `CONSOLE_DIST=../bank-console/dist` to serve the console, and `FEE_SPONSOR_ADDRESS` to pledge titles. [RUN.md step 11](RUN.md#step-11-write-the-three-bank-env-files) has every line for the three banks. A missing variable or secret file stops the node with the variable's name or the file's path, never a value.

The proof server sees the private inputs of every proof, so it runs beside the bank node on a network the bank controls: this machine by default, or a host named in `PROOF_SERVER_ALLOWED_HOSTS` for a node in a container. A public address is refused.

## 11. Deploying the title validator and freezing the validators (#26)

A person does this once, at the go/no-go point ([BUILD-PLAN.md](BUILD-PLAN.md)). The title script's hash is the policy ID of every title and its address is where every title lives, so it is deployed on its own and on purpose: `pnpm deploy:cardano` without `--only` deploys the registry and tUSD-D and only reports on the title. Test networks only; the deployer key stays in `.keys/`.

**Before deploying**, check each of these:

1. Every decision that changes the title script is settled and merged. A change after deployment means a new policy ID.
2. `main` is green, including the `aiken` job, and `contracts/cardano/COVERAGE.md` is complete (#23). Run the property tests on more samples once: `contracts/cardano/check-properties.sh`.
3. The tUSD-D policy recorded in `deployments/preprod.json` is final. It becomes a parameter of the title script for good.
4. The blueprint is the committed one, built as the earlier deployments were (the file records the Aiken version and the trace level):
   ```powershell
   cd contracts/cardano; aiken build; git diff --exit-code -- plutus.json; cd ../..
   corepack pnpm check:validator-freeze --network preprod
   ```
   The second command must end with `ok` and list `title` as not deployed yet.
5. The deployer holds enough: the reference script locks about 30 tADA, plus the fee. `corepack pnpm cardano:balances` shows it.
6. The working tree is clean and is the commit you mean to deploy from.

**Deploy:**

```powershell
corepack pnpm deploy:cardano --network preprod --only title
```

It applies the registry policy ID and then the tUSD-D policy ID from `deployments/preprod.json`, prints the policy ID and the enterprise address (`addr_test1w…`), publishes the reference script at the `always_fail` address in one transaction, waits until it is in a block, and only then writes the `title` section: `params`, `scriptHash`, `policyId`, `address`, `blueprintHash`, `referenceScript`. It refuses to run, before building anything, when the registry or tUSD-D is not recorded, when what is recorded no longer matches `plutus.json` (for example a blueprint built at another trace level), when the deployer cannot pay, and when a title is already recorded. If the wait ends without a block, nothing is written; the transaction hash is in the output, so look it up before running the step again.

Then check and commit:

```powershell
corepack pnpm --filter @clearshade/cardano verify-deployment --network preprod
corepack pnpm check:validator-freeze --network preprod
corepack pnpm docs:gen
```

Commit `deployments/preprod.json` and the regenerated documents together.

**Smoke run.** Mint one test title with the Issue builder (#25), on the chain:

```powershell
corepack pnpm cardano:smoke --network preprod
```

It refuses, before it builds anything, if the title is not deployed, if the `carrier` key is not a carrier of the registry on the chain, or if the fee sponsor is short of tADA; the message gives the `cardano:send` call that fixes a shortfall. The fee sponsor pays: it needs one ADA-only output of at least 5 tADA to put up as collateral and 6 tADA beside it. The script prints the explorer link of the transaction, waits for the block, reads the title back and checks its datum, and ends with a Markdown table and the title's enterprise address. On https://preprod.cardanoscan.io check that the token sits at that address with an inline datum. Post the table in #26 and #37.

The same script walks whole life cycles with `--flow pledge|sale|bank-sale|enforce|surrender`, or all five with `--flow all` (#25, #38), each on a test title of its own. For all five the fee sponsor needs 39 tADA beside its collateral output, and the `deployer` wallet, which stands for the importer and pays for the Buy, needs a collateral output of at least 5 tADA and 7 tADA beside it. `sale` and `bank-sale` need the `bank-c-member` key to be a bank of the registry. `enforce` waits about four minutes for the pledge to become enforceable. No key is generated: the exporter and the lender are accounts 1 and 2 of the deployer's mnemonic. Progress is kept in `.data/smoke/preprod.json` (transaction hashes, title IDs and times only); if a run stops, `--resume` continues it and never sends a step twice. The titles carry made-up values and stay on Preprod.

**Freeze, only after the go/no-go (#37) passes.** Tag the commit that holds `plutus.json` and `deployments/preprod.json`:

```powershell
git tag -a validators-v1 -m "Frozen validators: registry, deposit, title"
git push origin validators-v1
```

Until a `validators-v*` tag exists, `check:validator-freeze` and the CI job `validator-freeze` only report a changed validator. From the tag on they fail: on every push to `main`, and on every pull request that does not carry the label `validators-change`.

**Post in #26**, for the contracts reference and the README: for `always_fail`, `registry`, `deposit` and `title`, the script hash (the policy ID), the address, the reference-script UTxO and the parameters, all from `deployments/preprod.json` (the generated table in [CONTRACTS.md](CONTRACTS.md) §3 shows the title's hash and address after `docs:gen`); the commit the tag is on; and the explorer link of the smoke test.

**A change after the freeze** needs the whole team's agreement. Its pull request carries the label `validators-change`, which skips the CI job; once it is merged `main` stays red until the validator is deployed again and tagged `validators-v2`. Replacing the recorded title takes the flag whose name says what it does, and every title minted under the old policy ID is stranded:

```powershell
corepack pnpm deploy:cardano --network preprod --only title --redeploy-and-strand-every-title
```

Never deploy the registry again: a new seed gives a new registry policy ID, which changes the parameters of tUSD-D and of the title.

## 12. Three banks on one machine (#40)

The demo runs Bank A, Bank B and Bank C from one image, each with its own env file (`apps/bank-node/.env.bank-<x>`), database, keys and Midnight private state. The details are in [apps/bank-node/README.md](../apps/bank-node/README.md), under "Three banks on one machine".

```bash
pnpm onboard:bank --bank a      # and b, c: prepares .keys/bank-<x>/; never overwrites or prints a secret
pnpm infra:up && pnpm banks:up  # Docker Compose, profile "banks": 127.0.0.1:4101, 4102, 4103
pnpm banks:dev                  # or without Docker: three node processes
pnpm banks:down                 # stops the three; their volumes are kept
```

`pnpm onboard:bank` lists as `todo` the steps that need a network: adding the bank's leaf to the member tree on Midnight (`pnpm deploy:midnight`), adding Bank C to the registry on Cardano (`pnpm registry:update`), and the bank's platform API key. Run it again afterwards; a second run changes nothing.

The three banks share the one proof server of `pnpm infra:up`, so it sees the private inputs of all three. That is acceptable only on one machine, for the demo: in production each bank runs its own.

## 13. The back-office simulators (#44)

Two demo tools stand for systems outside ClearShade: a carrier's system, which issues titles through the platform's public API with the carrier's API key, and a core-banking stub, which a bank's node pays loans out into. How to set them up and run them, what they print, and the curl fallback are in [simulators/README.md](../simulators/README.md).

```bash
cp simulators/.env.example simulators/.env      # then fill it in; git ignores it
pnpm sim:carrier -- --bill CS-DOL-000123        # issue the demo's bill
pnpm sim:bank -- --bank bank-a --port 4201      # Bank A's core stub; 4202 and 4203 for B and C
```
