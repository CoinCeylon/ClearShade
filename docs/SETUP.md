# Setup

First draft (issue #5). Issue #51 completes it and runs the clean-machine test.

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

## 2. First run

```bash
cp .env.example .env
```

Fill in at least `POSTGRES_PASSWORD`, `CLEARSHADE_OWNER_PASSWORD`, `CLEARSHADE_APP_PASSWORD` and `BANK_A/B/C_DB_PASSWORD` with random values (`openssl rand -base64 24`). Put the same app and owner passwords into `DATABASE_URL` and `DATABASE_MIGRATION_URL`.

```bash
pnpm install
pnpm infra:up      # Postgres, proof server, local Midnight node and indexer; waits until healthy
pnpm build && pnpm test
```

### Local services

| Service | Address (127.0.0.1 only) | Notes |
| --- | --- | --- |
| PostgreSQL 16.16 | `127.0.0.1:5432` | Databases `clearshade`, `clearshade_test`, `bank_a`, `bank_b`, `bank_c` |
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

### The bank console, before the bank node exists

The bank console (`apps/bank-console`) is served by each bank node. Until the node has officer sign-in (#30, #39), three stand-in nodes serve it with the real security headers and one fictional officer each, held in memory:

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
5. **Update the registry** with a threshold of admin signatures (2 of 3). Write the new datum to a JSON file `{ "version", "carriers": [{ "keyHash", "code" }], "banks", "admins", "threshold" }`, then:
   ```powershell
   corepack pnpm registry:update --network preprod --datum registry-v2.json --admin admin-1 --admin admin-2
   ```
   `--dry-run` builds and evaluates without submitting. With fewer admin signatures than the threshold, evaluation fails and nothing is submitted.

For local runs, `--network devnet` uses the Yaci DevKit (`pnpm infra:cardano-local`): the deploy tops the deployer up from the local faucet, and writes `deployments/devnet.json`, which git ignores.

## 5. Still to write (#51)

- Faucets: Midnight Preview tNIGHT and DUST registration (#11).
- Anthropic API key.
- Installing Aiken 1.1.24 and the Compact toolchain.
- Deploy scripts (#10, #26, #27), seed data (#14) and demo reset.
- The clean-machine test and timings.
