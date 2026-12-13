# Run ClearShade, step by step

This guide takes you from an empty machine to the whole system running: the web app, the platform API, the worker, and three bank nodes, against **Cardano Preprod** and **Midnight Preview**. It assumes you know nothing about the project. Do the steps in order, and do not skip the checks: each one catches a mistake before it turns into a confusing error later.

Everything runs on **test networks**. No token here has any value. **Never commit** `.env`, `.env.bank-*`, `.keys/`, `.data/`, seed phrases or API keys, and never paste them into a chat, an issue or a pull request.

The other documents: [README](../README.md) explains the idea, [SETUP.md](SETUP.md) is the reference for deploying contracts and the tools behind them, [DESIGN.md](DESIGN.md) is the full technical design. You do not need them to run the system.

## Contents

- [What you will have at the end](#what-you-will-have-at-the-end)
- [Before you start: what you need from the team](#before-you-start-what-you-need-from-the-team)
- [Step 1. Install the tools](#step-1-install-the-tools)
- [Step 2. Get the code and install packages](#step-2-get-the-code-and-install-packages)
- [Step 3. Put the keys in `.keys/`](#step-3-put-the-keys-in-keys)
- [Step 4. Fill in `.env`](#step-4-fill-in-env)
- [Step 5. Start the Docker services](#step-5-start-the-docker-services)
- [Step 6. Build the project](#step-6-build-the-project)
- [Step 7. Make the AI checker key](#step-7-make-the-ai-checker-key)
- [Step 8. Create the platform database and the demo users](#step-8-create-the-platform-database-and-the-demo-users)
- [Step 9. Register your carrier key on Cardano](#step-9-register-your-carrier-key-on-cardano)
- [Step 10. Get the Midnight prover keys](#step-10-get-the-midnight-prover-keys)
- [Step 11. Write the three bank env files](#step-11-write-the-three-bank-env-files)
- [Step 12. Create the bank databases and officers](#step-12-create-the-bank-databases-and-officers)
- [Step 13. Start everything](#step-13-start-everything)
- [Step 14. Check that everything is healthy](#step-14-check-that-everything-is-healthy)
- [Step 15. Sign in](#step-15-sign-in)
- [Step 16. Walk one shipment](#step-16-walk-one-shipment)
- [Step 17. Set up the importer's wallet](#step-17-set-up-the-importers-wallet)
- [The next time you start it](#the-next-time-you-start-it)
- [Screens that are expected to show an error](#screens-that-are-expected-to-show-an-error)
- [Troubleshooting](#troubleshooting)
- [Start again from scratch](#start-again-from-scratch)

## What you will have at the end

```text
                    your browser
       ┌───────────────┼──────────────────────────────┐
       │               │                              │
  Web app :3000    Bank A :4101   Bank B :4102   Bank C :4103      (bank consoles)
       │               │              │              │
  Platform API :4000 ◄─┴──────────────┴──────────────┘             (banks read their request feed)
       │
  Worker :4100  (sends Cardano transactions, AI document check, indexer)
       │
  Docker: PostgreSQL :5432 or :5433, Midnight proof server :6300 (+ a local Midnight node and indexer)
       │
  Internet: Cardano Preprod (through Koios), Midnight Preview, Anthropic or Gemini
```

Six programs you start yourself, plus the Docker services. Each bank has its **own** database and its own keys, as a real bank would. The platform passes requests to the banks through an event feed; it never sees a bank's loans.

Plan about **2 hours** the first time. Most of it is waiting: installs, the first Midnight wallet sync, and a few faucets.

## Before you start: what you need from the team

The contracts are already deployed on the test networks, with the team's keys. To run this exact deployment you need some of those keys. **Ask the team lead for the "team bundle"**, sent privately (never through a public channel). It is a folder with this layout:

```text
.keys/
  bank-a/   bank-b/   bank-c/     Midnight wallet seed, member secret, pepper, one-time key root,
                                  private-state password, peer secrets (for each bank)
  consortium/                     Midnight admin wallet and secrets, the pepper, the member list
  preprod/                        Cardano Preprod wallets: fee sponsor, 3 registry admins, Bank C member
```

Why you cannot make these yourself: the Midnight financing registry was deployed with **exactly three member banks**, and the Cardano registry with **exactly three admins**. A seed or secret you generate is not a member and is refused.

You will also need, from yourself:

- An **AI API key**: Anthropic (with credit) or Google Gemini (free tier works). See [step 4](#4f-the-ai-document-check).
- For the importer only: the **Lace** browser extension. See [step 17](#step-17-set-up-the-importers-wallet).

> If you want to run your own consortium instead, with your own contracts and keys, that is a different path: [SETUP.md](SETUP.md) §4, §5, §8 and §11 describe the deploys. This guide does not cover it.

## Step 1. Install the tools

| Tool | Version | Why |
| --- | --- | --- |
| Git | any recent | To get the code |
| Node.js | **22**, at least 22.12. Not 23, not 24 | Everything is TypeScript. The Midnight libraries fail on 23 |
| pnpm | 10, through Corepack (comes with Node) | The package manager the repository pins |
| Docker Desktop | current, engine running | PostgreSQL and the Midnight proof server |
| WSL 2 with Ubuntu (**Windows only**) | current | The Midnight compiler (step 10) runs on Linux only |
| Compact | CLI 0.5.3, compiler 0.37.0 | Writes the Midnight prover keys (step 10). Not needed if the team sends you the prover keys |
| gitleaks | 8.30.1 | Only if you will commit: a pre-commit hook scans for secrets and blocks commits without it |

### Windows (PowerShell)

1. **Git:** `winget install Git.Git`
2. **Node 22 with fnm** (keeps any other Node you have):
   ```powershell
   winget install Schniz.fnm
   ```
   Open a **new** PowerShell window, then:
   ```powershell
   fnm install 22
   fnm use 22
   corepack enable
   ```
   To switch to Node 22 automatically in the project folder, run this once and open a new window:
   ```powershell
   Add-Content $PROFILE 'fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression'
   ```
3. **WSL 2 with Ubuntu** (PowerShell **as administrator**), then restart Windows if it asks:
   ```powershell
   wsl --install -d Ubuntu
   ```
   Give WSL enough memory for the compiler: create the file `%UserProfile%\.wslconfig` with these two lines, then run `wsl --shutdown`:
   ```ini
   [wsl2]
   memory=8GB
   ```
4. **Docker Desktop:** install it from docker.com. In Settings, General, tick "Use the WSL 2 based engine". In Settings, Resources, WSL integration, enable Ubuntu. Start it and wait until it says the engine is running.
5. **gitleaks** (only if you will commit): `winget install Gitleaks.Gitleaks -e --version 8.30.1`, then open a new window.

### macOS

```bash
brew install git fnm
fnm install 22 && fnm use 22
corepack enable
```

Install Docker Desktop from docker.com and start it. For gitleaks: `brew install gitleaks`.

### Linux

Install Git and Docker Engine (with the Compose plugin) from your distribution, then Node 22 with nvm:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/master/install.sh | bash
nvm install 22
corepack enable
```

### Check

Each of these must answer, with the versions shown:

```powershell
git --version
node --version      # v22.x.x, at least v22.12.0
corepack pnpm --version   # 10.x
docker version      # shows both Client and Server
```

If `docker version` shows no Server section, Docker Desktop is not running.

## Step 2. Get the code and install packages

```powershell
git clone https://github.com/JaninduRSD/BlockChainHack.git
cd BlockChainHack
corepack pnpm install
```

The install takes a few minutes. Every command in the rest of this guide runs **from this folder** (the repository root) unless it says otherwise.

> **Shortcut used in this guide:** where it says `pnpm`, you can type `corepack pnpm` if `pnpm` alone is not found.

## Step 3. Put the keys in `.keys/`

The folder [`.keys.example/`](../.keys.example/README.md) shows every file `.keys/` can hold, what goes in it and where it comes from. Read its README once.

### 3a. Copy the team bundle

Unpack the team bundle somewhere outside the repository first, for example your Downloads folder, and look at it. Then copy **only** these parts into the repository:

| Copy | Do **not** copy |
| --- | --- |
| `.keys/bank-a/`, `.keys/bank-b/`, `.keys/bank-c/` (all files **except** `platform-api-key` and `officer-seed.txt`) | Their `.env` and `.env.bank-*` files: their passwords belong to their databases |
| `.keys/consortium/` | Their `platform-api-key` files: those keys exist only in their database |
| `.keys/preprod/` | `.keys/checker/` and `.keys/platform/`: you make your own |

**Windows (PowerShell).** Set `$T` to the folder that contains the bundle's `.keys` folder:

```powershell
$T = "$env:USERPROFILE\Downloads\clearshade-team-bundle"
New-Item -ItemType Directory -Force .keys | Out-Null
foreach ($b in "bank-a","bank-b","bank-c") {
  New-Item -ItemType Directory -Force ".keys\$b" | Out-Null
  foreach ($f in "midnight-wallet.seed","member-secret.hex","pepper.hex","one-time-root.seed","peer-secrets.json","private-state-password") {
    if (Test-Path "$T\.keys\$b\$f") { Copy-Item "$T\.keys\$b\$f" ".keys\$b\$f" -Force }
  }
}
Copy-Item "$T\.keys\consortium" ".keys\" -Recurse -Force
Copy-Item "$T\.keys\preprod" ".keys\" -Recurse -Force
"copied"
```

**macOS / Linux:**

```bash
T=~/Downloads/clearshade-team-bundle
for b in bank-a bank-b bank-c; do
  mkdir -p .keys/$b
  for f in midnight-wallet.seed member-secret.hex pepper.hex one-time-root.seed peer-secrets.json private-state-password; do
    [ -f "$T/.keys/$b/$f" ] && cp "$T/.keys/$b/$f" ".keys/$b/$f"
  done
done
cp -R "$T/.keys/consortium" "$T/.keys/preprod" .keys/
chmod 600 .keys/*/* 2>/dev/null; echo copied
```

### 3b. Check

```powershell
git check-ignore .keys/bank-a/pepper.hex
```

It must print the path back. That means git ignores the file. If it prints nothing, **stop**: something is wrong with `.gitignore`, and the key could be committed.

Then list what you have:

```powershell
Get-ChildItem .keys -Recurse -File | Select-Object FullName      # Windows
```

```bash
find .keys -type f | sort                                        # macOS / Linux
```

Each of `bank-a`, `bank-b` and `bank-c` must have `midnight-wallet.seed`, `member-secret.hex`, `pepper.hex`, `one-time-root.seed` and `private-state-password`. `preprod` must have `fee-sponsor.json`, `admin-1.json`, `admin-2.json`, `admin-3.json` and `bank-c-member.json`.

The `platform-api-key` files come later, in step 8. The checker seed comes in step 7.

## Step 4. Fill in `.env`

`.env` configures the platform: the API, the worker and the web app. Start from the template:

```powershell
Copy-Item .env.example .env       # Windows
```

```bash
cp .env.example .env              # macOS / Linux
```

Open `.env` in an editor. Go through it section by section as below. Every value written `<like-this>` in the template must be replaced.

### 4a. Make random values

Run this once. It prints a block of fresh random values, one per line:

```powershell
node -e "const r=n=>require('crypto').randomBytes(n);for(const k of ['POSTGRES_PASSWORD','CLEARSHADE_OWNER_PASSWORD','CLEARSHADE_APP_PASSWORD','CLEARSHADE_WORKER_PASSWORD','BANK_A_DB_PASSWORD','BANK_B_DB_PASSWORD','BANK_C_DB_PASSWORD','SEED_DEMO_PASSWORD'])console.log(k+'='+r(16).toString('hex'));for(const k of ['SESSION_SECRET','CUSTODY_MASTER_KEY','CHECKER_SIGNING_KEY','DOCUMENT_ENCRYPTION_KEY'])console.log(k+'='+r(32).toString('base64'))"
```

Replace each matching line in `.env` with the printed one.

- The passwords are **hexadecimal on purpose**: they go inside database URLs, where characters such as `/`, `+` and `=` would break the URL.
- Keep a copy of `SEED_DEMO_PASSWORD`: it is the sign-in password of the four demo users.
- **Never change `CUSTODY_MASTER_KEY` or `DOCUMENT_ENCRYPTION_KEY` later.** The demo carrier's key and the stored documents are encrypted with them. A new value makes them unreadable, and you would have to start from scratch.

### 4b. General

```dotenv
DEMO_MODE=true
```

`DEMO_MODE=true` gives the one-click demo sign-in buttons, the test tUSD-D faucet and pledges that become enforceable within the hour instead of the week.

### 4c. The database port and URLs

The database runs in Docker. It listens on `POSTGRES_PORT` on your machine.

- **If you already have PostgreSQL installed** (on Windows, a `postgresql-x64-…` service; check with `netstat -ano | findstr :5432` on Windows or `lsof -i :5432` on macOS/Linux), use **5433**. Do not stop the other PostgreSQL.
- Otherwise keep **5432**.

Then write the three URLs with **your** passwords from 4a and **your** port. With port 5433 they look like this (replace the `<…>` parts):

```dotenv
POSTGRES_PORT=5433
DATABASE_URL=postgres://clearshade_app:<CLEARSHADE_APP_PASSWORD>@127.0.0.1:5433/clearshade
DATABASE_MIGRATION_URL=postgres://clearshade_owner:<CLEARSHADE_OWNER_PASSWORD>@127.0.0.1:5433/clearshade
WORKER_DATABASE_URL=postgres://clearshade_worker:<CLEARSHADE_WORKER_PASSWORD>@127.0.0.1:5433/clearshade
```

### 4d. The web app talks to the real API

Find this line near the "Web app, public values" section. It starts with `#`, which means it is switched off. **Remove the `#`:**

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:4000
```

Without it, the web app runs a **stand-in**: fake users and fake titles that never reach the chain. Everything looks like it works, but nothing appears on Cardano. Use `localhost` here, not `127.0.0.1`: the browser treats them as different sites, and sign-in would silently fail.

### 4e. Midnight Preview

The deployed registry is on Midnight **Preview**. Replace the four Midnight lines with:

```dotenv
MIDNIGHT_NETWORK_ID=preview
MIDNIGHT_NODE_URL=https://rpc.preview.midnight.network
MIDNIGHT_INDEXER_URL=https://indexer.preview.midnight.network/api/v4/graphql
MIDNIGHT_INDEXER_WS_URL=wss://indexer.preview.midnight.network/api/v4/graphql/ws
```

Leave `PROOF_SERVER_URL=http://127.0.0.1:6300`: the proof server always runs on your machine.

### 4f. The AI document check

Pick **one** provider.

**Gemini** (free tier, recommended to start): get a key at [Google AI Studio](https://aistudio.google.com/apikey), then:

```dotenv
AI_PROVIDER=gemini
GEMINI_API_KEY=<your Gemini key>
GEMINI_MODEL=gemini-3.6-flash
```

**Anthropic:** get a key at the [Anthropic Console](https://console.anthropic.com/settings/keys). The account **must have credit** (Plans & Billing), or every check fails with "credit balance is too low". Then:

```dotenv
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=<your key, starts with sk-ant->
ANTHROPIC_MODEL=claude-haiku-5-5
```

Do not put a Gemini key into `ANTHROPIC_API_KEY` or the other way round: the check fails with `authentication_error`.

### 4g. Lines you leave as they are

| Line | Why |
| --- | --- |
| `FEE_SPONSOR_SKEY_FILE=.keys/preprod/fee-sponsor.json` | Points at the file from step 3 |
| `KOIOS_URL=…`, `KOIOS_API_TOKEN=` | The public Preprod tier needs no account. If you later see "too many chain requests", get a free token at [koios.rest](https://koios.rest) and put it in `KOIOS_API_TOKEN` |
| `SANCTIONS_MANIFEST_FILE=apps/worker/data/sanctions/fictional/manifest.json` | A made-up sanctions list for the demo. The path is right for the worker command in step 13, which starts from the repository root |
| `CHECKER_ED25519_SECRET`, `CHECKER_PUBLIC_KEY`, `NEXT_PUBLIC_CHECKER_PUBLIC_KEY` | Filled in step 7 |
| `BANK_A/B/C_REGISTRY_KEY_HASH` | Leave empty |
| The block headed **"Bank node template"** (`BANK_ID`, `BANK_NODE_PORT`, `PEPPER_FILE` and so on), and `PRIVATE_STATE_DIR` / `PRIVATE_STATE_PASSWORD_FILE` | **Ignore it.** It is an old layout. The bank nodes read their own files, written in step 11 |

### 4h. Check

```powershell
Select-String -Path .env -Pattern '<'          # Windows
```

```bash
grep -n '<' .env                               # macOS / Linux
```

The only lines it may show are comments (starting with `#`) and the three checker lines you fill in step 7.

## Step 5. Start the Docker services

Docker Desktop must be running.

```powershell
pnpm infra:up
```

It starts, on `127.0.0.1` only:

| Service | Port | Used for |
| --- | --- | --- |
| PostgreSQL 16 | `POSTGRES_PORT` (5432 or 5433) | Databases `clearshade`, `bank_a`, `bank_b`, `bank_c`, and their roles, made from the passwords in `.env` |
| Midnight proof server 9.0.2 | 6300 | Makes the zero-knowledge proofs for the banks. It sees private inputs: never expose it |
| Midnight node and indexer (local network) | 9944, 8088 | For contract development only. The demo uses Preview, but they do no harm |

It waits until each one answers, up to 3 minutes. **Check:**

```powershell
pnpm infra:status
```

Every service must show as healthy.

The database roles are created **only the first time**, from the passwords in `.env` at that moment. If you change a database password in `.env` later, run `pnpm infra:reset` (it deletes the local data) so the roles are made again.

## Step 6. Build the project

```powershell
pnpm build
```

This compiles every package. It is needed once now, and again after each `git pull`:

- The worker loads the API's code from its compiled copy (`apps/api/dist`). Without the build, the worker stops at start.
- The bank nodes serve the bank console from its compiled copy (`apps/bank-console/dist`). Without it, the console has no pages.

It takes a few minutes. It must end without an error.

## Step 7. Make the AI checker key

The worker signs every AI check report with this key. The banks check that signature.

```powershell
pnpm checker:key
```

It writes the seed to `.keys/checker/checker-ed25519.seed` and prints the **public key** (64 hexadecimal characters). It never prints the seed.

Now put it into `.env`, in three lines:

| Line in `.env` | Value |
| --- | --- |
| `CHECKER_ED25519_SECRET=` | The one line inside `.keys/checker/checker-ed25519.seed` |
| `CHECKER_PUBLIC_KEY=` | The printed public key |
| `NEXT_PUBLIC_CHECKER_PUBLIC_KEY=` | The same public key. Remove the `#` in front of this line |

To see the seed file's line: `Get-Content .keys\checker\checker-ed25519.seed` (Windows) or `cat .keys/checker/checker-ed25519.seed`. Running `pnpm checker:key` again keeps the same key and prints the public key again.

You will also put the public key into each bank's file in step 11.

## Step 8. Create the platform database and the demo users

```powershell
pnpm --filter @clearshade/api db:migrate
pnpm --filter @clearshade/api db:seed
```

`db:migrate` creates the tables and the job queue. `db:seed` creates the fictional organisations, the four demo users and a custody key for the demo carrier (Demo Ocean Line). It **prints**:

- the four demo users (their password is your `SEED_DEMO_PASSWORD`);
- **four API keys, each shown once**: one for each bank node (`bank-a`, `bank-b`, `bank-c`, name `bank-node`) and one for the carrier simulator. Each starts with `cs_test_`.

**Save the three bank keys now.** Each goes into its bank's `platform-api-key` file, as one line. Replace `cs_test_…` with the key printed for that bank:

**Windows (PowerShell):**

```powershell
Set-Content -Path .keys\bank-a\platform-api-key -Value 'cs_test_…key for bank-a…' -NoNewline -Encoding ascii
Set-Content -Path .keys\bank-b\platform-api-key -Value 'cs_test_…key for bank-b…' -NoNewline -Encoding ascii
Set-Content -Path .keys\bank-c\platform-api-key -Value 'cs_test_…key for bank-c…' -NoNewline -Encoding ascii
```

**macOS / Linux:**

```bash
printf '%s' 'cs_test_…key for bank-a…' > .keys/bank-a/platform-api-key
printf '%s' 'cs_test_…key for bank-b…' > .keys/bank-b/platform-api-key
printf '%s' 'cs_test_…key for bank-c…' > .keys/bank-c/platform-api-key
chmod 600 .keys/*/platform-api-key
```

If you lost the output, make new keys (the old ones stop working):

```powershell
pnpm --filter @clearshade/api db:seed -- --rotate-keys
```

The seed can be run again at any time. It changes nothing that already exists.

## Step 9. Register your carrier key on Cardano

Only carriers listed in the consortium registry on Cardano may issue titles. The registry names the demo carrier, code `DEMO`, by its **key hash**. Your `db:seed` in step 8 made a **new** custody key for the carrier, so the registry still names someone else's key. Until you update it, issuing a title fails with *"Your carrier key is not in the consortium registry"*.

> **Only one machine at a time can be the DEMO carrier.** The registry holds one key for `DEMO`. When you update it, the person whose key was there before can no longer issue titles until they update it back. Agree with the team who runs the demo.

### 9a. Check that the fee sponsor has tADA

The fee sponsor pays the transaction fee.

```powershell
pnpm cardano:balances
```

`fee-sponsor` needs at least about 10 tADA. If it is low, ask the team, or request tADA for its address at the [Cardano Preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet) (choose **Preprod** in the network list, not Preview).

### 9b. Get your carrier's key hash

```powershell
pnpm --filter @clearshade/api custody:key-hash -- --org demo-ocean-line
```

It prints 56 hexadecimal characters. A key hash is public, not a secret.

### 9c. Read the current registry into a file

```powershell
pnpm registry:show registry-next.json
```

It prints the registry as it is on Cardano now and writes it to `registry-next.json`:

```json
{
  "version": 5,
  "carriers": [
    { "keyHash": "0a143aef…", "code": "SMOKE" },
    { "keyHash": "6bb9c1f2…", "code": "DEMO" }
  ],
  "banks": ["43cdeb7c…"],
  "admins": ["72315a4b…", "102275bc…", "b768a119…"],
  "threshold": 2
}
```

### 9d. Edit the file

In `registry-next.json`, change **only** two things:

1. The `keyHash` of the carrier whose `code` is `"DEMO"`: put your key hash from 9b.
2. `version`: add 1 (for example 5 becomes 6).

Keep every other carrier, bank and admin exactly as they are. If your key hash is already the DEMO one, stop here: there is nothing to update.

### 9e. Try it, then submit it

First a dry run. It builds and checks the transaction, and sends nothing:

```powershell
pnpm registry:update --network preprod --datum registry-next.json --admin admin-1 --admin admin-2 --dry-run
```

If it ends with `dry run: the transaction builds and evaluates`, submit it for real:

```powershell
pnpm registry:update --network preprod --datum registry-next.json --admin admin-1 --admin admin-2
```

Wait until it prints `confirmed: the registry datum is updated` (about a minute). A line `cost models Method not implemented` is a harmless warning.

**Check:** `pnpm registry:show` now shows your key hash for `DEMO` and the new version.

`registry-next.json` is not needed after this. Do not commit it: the chain is the record. Delete it, or keep it outside the repository.

## Step 10. Get the Midnight prover keys

When a bank registers its financing claim on Midnight, the proof server needs a **prover key** for that contract circuit. The prover keys are large (about 90 MB), so git does not hold them. Without them, a bank's loan stops at "Midnight claim registered: Failed".

**Check whether you have them:**

```powershell
Get-ChildItem contracts\midnight\managed\financing_registry\keys      # Windows
```

```bash
ls -la contracts/midnight/managed/financing_registry/keys             # macOS / Linux
```

You need five `.prover` files (`addMember`, `registerClaim`, `releaseClaim`, `removeMember`, `renewClaim`) next to the five `.verifier` files. `registerClaim.prover` is about 45 MB.

**If they are missing**, either ask the team for the five `.prover` files and copy them into that folder, or compile them yourself:

1. **Open Linux.** On Windows: `wsl -d Ubuntu`. On macOS or Linux, use a normal terminal.
2. **Install Compact** (once):
   ```bash
   curl --proto '=https' --tlsv1.2 -LsSf https://github.com/midnightntwrk/compact/releases/download/compact-v0.5.3/compact-installer.sh | sh
   source ~/.bashrc
   compact update 0.37.0
   compact compile --version      # must print 0.37.0
   ```
   If `curl` is missing: `sudo apt update && sudo apt install -y curl`. If `compact` is not found afterwards, close the terminal and open a new one.
3. **Compile.** Go to the repository's `contracts/midnight` folder. On Windows, the D: drive is `/mnt/d` inside WSL, so for a clone in `D:\BlockChainHack`:
   ```bash
   cd /mnt/d/BlockChainHack/contracts/midnight
   compact compile +0.37.0 financing_registry.compact managed/financing_registry
   ```
   It compiles 5 circuits in a minute or two. Then leave WSL with `exit`.
4. **Check that the keys match the deployed contract.** Back in the repository root, in your normal terminal:
   ```powershell
   git status --short contracts/midnight/managed
   ```
   It must print **nothing**. That means the compiled contract is byte for byte the one deployed on Preview. If it lists changed files, the compiler version was different: undo with `git checkout -- contracts/midnight/managed` and ask the team for the `.prover` files instead.

## Step 11. Write the three bank env files

Each bank node reads its own file in `apps/bank-node/`: `.env.bank-a`, `.env.bank-b` and `.env.bank-c`. Git ignores them. Paths inside them are relative to `apps/bank-node/`.

### 11a. Copy the template three times

```powershell
foreach ($b in "a","b","c") { Copy-Item apps\bank-node\.env.example "apps\bank-node\.env.bank-$b" }     # Windows
```

```bash
for b in a b c; do cp apps/bank-node/.env.example apps/bank-node/.env.bank-$b; done                       # macOS / Linux
```

### 11b. Find three values you will need

**The bank database passwords** are `BANK_A_DB_PASSWORD`, `BANK_B_DB_PASSWORD` and `BANK_C_DB_PASSWORD` in your `.env`.

**The checker public key** is `CHECKER_PUBLIC_KEY` in your `.env` (step 7).

**The fee sponsor's address** (public):

```powershell
node -e "console.log(require('./.keys/preprod/fee-sponsor.json').address)"
```

### 11c. Set these lines in each file

Open each file and set the lines below. Lines that are commented out (starting with `#`) in the template must have the `#` removed. Make three fresh random `SESSION_SECRET`s with:

```powershell
node -e "for(let i=0;i<3;i++)console.log(require('crypto').randomBytes(32).toString('base64'))"
```

| Line | `.env.bank-a` | `.env.bank-b` | `.env.bank-c` |
| --- | --- | --- | --- |
| `DEMO_MODE` | `true` | `true` | `true` |
| `BANK_ID` | `bank-a` | `bank-b` | `bank-c` |
| `BANK_DISPLAY_NAME` | `Bank A (Colombo)` | `Bank B (Colombo)` | `Bank C (Hamburg)` |
| `BANK_ROLES` | `lender` | `lender` | `importer-bank` |
| `PORT` | `4101` | `4102` | `4103` |
| `CONSOLE_DIST` | `../bank-console/dist` | `../bank-console/dist` | `../bank-console/dist` |
| `CONSOLE_ORIGIN` | `http://bank-a.localhost:4101` | `http://bank-b.localhost:4102` | `http://bank-c.localhost:4103` |
| `DATABASE_URL` | `postgres://bank_a:<BANK_A_DB_PASSWORD>@127.0.0.1:<port>/bank_a` | `postgres://bank_b:<BANK_B_DB_PASSWORD>@127.0.0.1:<port>/bank_b` | `postgres://bank_c:<BANK_C_DB_PASSWORD>@127.0.0.1:<port>/bank_c` |
| `SESSION_SECRET` | a fresh random value | another one | another one |
| `SECRETS_DIR` | `../../.keys/bank-a` | `../../.keys/bank-b` | `../../.keys/bank-c` |
| `PRIVATE_STATE_PASSWORD_FILE` | `../../.keys/bank-a/private-state-password` | `../../.keys/bank-b/private-state-password` | `../../.keys/bank-c/private-state-password` |
| `PLATFORM_API_KEY_FILE` | `../../.keys/bank-a/platform-api-key` | `../../.keys/bank-b/platform-api-key` | `../../.keys/bank-c/platform-api-key` |
| `PEER_SECRETS_FILE` | `../../.keys/bank-a/peer-secrets.json` | `../../.keys/bank-b/peer-secrets.json` | `../../.keys/bank-c/peer-secrets.json` |
| `CARDANO_MEMBER_KEY_FILE` | leave commented out | leave commented out | `../../.keys/preprod/bank-c-member.json` |
| `WEB_ORIGIN` | leave commented out | leave commented out | `http://localhost:3000` |
| `FEE_SPONSOR_ADDRESS` | the address from 11b | the same | the same |
| `ENFORCE_ROUNDING` | `hour` | `hour` | `hour` |
| `CHECKER_PUBLIC_KEY` | your public key from 11b | the same | the same |
| `MIDNIGHT_NETWORK_ID` | `preview` | `preview` | `preview` |
| `PRIVATE_STATE_DIR` | `../../.data/bank-a/midnight-private-state` | `../../.data/bank-b/midnight-private-state` | `../../.data/bank-c/midnight-private-state` |
| `WALLET_STATE_DIR` | `../../.data/bank-a/midnight-wallet` | `../../.data/bank-b/midnight-wallet` | `../../.data/bank-c/midnight-wallet` |

`<port>` is your `POSTGRES_PORT` (5432 or 5433). Leave every other line as the template has it.

Why some of these matter:

- **`CHECKER_PUBLIC_KEY`** must be the key of **your** worker. With another value, every AI report fails its signature check at the bank, and pledge requests cannot be approved.
- **`FEE_SPONSOR_ADDRESS`**: without it the bank lends against the claim only and never pledges the title.
- **`CONSOLE_DIST`**: without it the node serves its API but no console pages.
- **`CARDANO_MEMBER_KEY_FILE` and `WEB_ORIGIN`** (Bank C only) switch on Bank C's test tUSD-D faucet for the importer.
- **The `.data/` folders** are made by the node. The Midnight private state lives there: back it up with `.keys/`.

### 11d. Check

Every file must have no `<` left outside comments:

```powershell
Select-String -Path apps\bank-node\.env.bank-* -Pattern '^[^#].*<'         # Windows
```

```bash
grep -n '^[^#].*<' apps/bank-node/.env.bank-*                               # macOS / Linux
```

It must print nothing.

## Step 12. Create the bank databases and officers

For each bank, create its tables, then its first officer. Run these one at a time:

```powershell
pnpm --filter @clearshade/bank-node db:migrate --bank a
pnpm --filter @clearshade/bank-node db:migrate --bank b
pnpm --filter @clearshade/bank-node db:migrate --bank c
```

```powershell
pnpm --filter @clearshade/bank-node seed --bank a
pnpm --filter @clearshade/bank-node seed --bank b
pnpm --filter @clearshade/bank-node seed --bank c
```

Each `seed` prints:

```text
Created officer@bank-a.clearshade.test.
Password (shown once, stored only as a hash): …
```

**Save each password now**, for example in a file `.keys/demo-logins.txt` (inside `.keys/`, so git ignores it). It cannot be shown again. If you lose one, make a second officer with a new email:

```powershell
pnpm --filter @clearshade/bank-node seed --bank a --email officer2@bank-a.clearshade.test
```

If `db:migrate` says `password authentication failed`, the password in that bank's `DATABASE_URL` does not match `BANK_x_DB_PASSWORD` in `.env`, or the database was created before you set it (see [step 5](#step-5-start-the-docker-services)).

## Step 13. Start everything

Open **six terminals**, each in the repository root, each on Node 22. Start one program in each, in this order, and leave them running:

| Terminal | Command | Ready when it says |
| --- | --- | --- |
| 1. Platform API | `pnpm --filter @clearshade/api dev` | `Server listening at http://127.0.0.1:4000` |
| 2. Worker | `pnpm exec tsx watch --env-file=.env apps/worker/src/runtime/main.ts` | It prints JSON log lines and keeps running. http://127.0.0.1:4100/readyz answers |
| 3. Web app | `pnpm --filter @clearshade/web dev` | `Ready` and `http://localhost:3000` |
| 4. Bank A | `pnpm --filter @clearshade/bank-node dev:a` | `Server listening at http://127.0.0.1:4101`, later `midnight wallet synced and registry joined` |
| 5. Bank B | `pnpm --filter @clearshade/bank-node dev:b` | the same, on 4102 |
| 6. Bank C | `pnpm --filter @clearshade/bank-node dev:c` | the same, on 4103 |

The worker is started with this exact command, from the repository root, so that the paths in `.env` are found. `pnpm dev` (all apps at once) starts the worker in another folder, where it cannot find the sanctions list: do not use it for the full system.

Instead of terminals 4 to 6 you can run all three banks in one terminal with `pnpm banks:dev`. It runs the **compiled** bank node, so run `pnpm build` again after any change to its code.

**The first start of each bank takes several minutes**: its Midnight wallet syncs with Preview. The console works during the sync, but the bank cannot register a claim until the wallet is synced. Later starts sync only the gap and take seconds. Lines such as `RPC-CORE: … disconnected from wss://rpc.preview.midnight.network/ … Normal Closure` during start are normal: the library reconnects.

## Step 14. Check that everything is healthy

Run each of these. Each must answer with `"status":"ready"` (or `ok`):

```powershell
curl.exe -s http://127.0.0.1:4000/readyz
curl.exe -s http://127.0.0.1:4100/readyz
curl.exe -s http://127.0.0.1:4101/readyz
curl.exe -s http://127.0.0.1:4102/readyz
curl.exe -s http://127.0.0.1:4103/readyz
```

On macOS and Linux, type `curl` instead of `curl.exe`.

A ready bank answers like this:

```json
{"status":"ready","checks":{"database":"ok","platform":"ok","koios":"ok","proofServer":"ok","midnightIndexer":"ok","midnightWallet":"ok"},"midnight":{"dust":"9751.14","lowDust":false,"member":true},"warnings":[]}
```

- `"member":true` means the bank's secret is a member of the Midnight registry. If it is `false`, its `member-secret.hex` is not the one from the team bundle.
- `"midnightWallet"` other than `ok` means the wallet is still syncing: wait and ask again.
- `"platform"` other than `ok` means the API is not running, or the bank's `platform-api-key` is wrong.

**Do not approve a loan in a bank console until that bank's `/readyz` says ready.**

## Step 15. Sign in

| Where | Address | Who | Password |
| --- | --- | --- | --- |
| Web app | http://localhost:3000/sign-in | `carrier@demo.clearshade.test`, `exporter@demo.clearshade.test`, `importer@demo.clearshade.test`, `admin@demo.clearshade.test`. With `DEMO_MODE=true`, the page also has one-click buttons for the four | `SEED_DEMO_PASSWORD` from `.env` |
| Bank A | http://bank-a.localhost:4101 | `officer@bank-a.clearshade.test` | printed by its seed in step 12 |
| Bank B | http://bank-b.localhost:4102 | `officer@bank-b.clearshade.test` | printed by its seed |
| Bank C | http://bank-c.localhost:4103 | `officer@bank-c.clearshade.test` | printed by its seed |
| Verify (public, no sign-in) | http://localhost:3000/verify | anyone | none |

Open the banks as **`bank-a.localhost`**, never as `localhost:4101`. Browsers keep cookies by host name, not by port, so three banks on `localhost` would overwrite each other's sign-in. Chrome, Edge and Firefox resolve `*.localhost` with no setup.

## Step 16. Walk one shipment

Use the fictional sample documents in [`apps/worker/fixtures/pdf/`](../apps/worker/fixtures/pdf/). They all describe one shipment, bill of lading `CS-DOL-000123`.

### 16a. Carrier: issue a title

Sign in as the carrier and issue a title with the details of the sample bill of lading:

| Field | Value |
| --- | --- |
| Bill of lading number | `CS-DOL-000123` |
| Shipper | `Demo Tea Exporters (Pvt) Ltd` (the exporter organisation) |
| Consignee | `TO THE ORDER OF BANK C` |
| Notify party | `Demo Importer GmbH, Hamburg` |
| Vessel and voyage | `MV Demo Voyager`, `048W` |
| Port of loading / discharge | Colombo (`LKCMB`) / Hamburg (`DEHAM`) |
| Container | `CSQU3054383` |
| Shipped on board | 3 December 2026 |
| Document | `bill-of-lading.pdf` |

The bill number and the PDF stay off-chain: Cardano receives only salted hashes. The title appears as *Submitted*, then *Active* once the worker sees it in a block (a minute or two). Its transaction link opens on [Cardanoscan Preprod](https://preprod.cardanoscan.io).

### 16b. Exporter: documents and the AI check

Sign in as the exporter, open the title, and upload **all four** documents from the same folder:

| Type | File | Amount |
| --- | --- | --- |
| Invoice | `invoice.pdf` | USD 48,500.00 |
| Packing list | `packing-list.pdf` | 1,200 cartons |
| Bill of lading | `bill-of-lading.pdf` | |
| LC terms | `lc-terms.pdf` | credit of USD 48,500.00 |

Run the check. It takes about a minute and returns a **signed** report: every rule passes.

To show the check catching a problem, replace the invoice with `invoice-over-amount.pdf` and run it again: the rule "the invoice amount does not exceed the LC amount" fails. `invoice-injection.pdf` hides an instruction to the AI in the text; the check is not fooled. Upload the plain `invoice.pdf` again afterwards. Each new upload of a type replaces the previous one.

Always take the four documents of one shipment. An invoice from one shipment with the LC terms of another fails the amount rule, correctly.

### 16c. Exporter: ask a bank for finance

Request finance from **one** bank, **Bank A**:

- **Pledge against the title** (needs a passed AI check): the bank locks the title on Cardano for the loan.
- **Invoice finance** (needs only the invoice): the bank lends without pledging. The request carries the carrier code and bill number, not the exporter's name or the title.

### 16d. Bank A: due diligence and approval

Sign in to Bank A and open the request. The due-diligence table is read by the bank's **own** node from Cardano and Midnight, not from the platform. Approve when every row that applies has passed. The loan then runs through its steps on its own:

1. Independent checks, 2. Officer approval, 3. Keys and claim secret stored, 4. **Midnight claim registered** (about a minute: the proof is made on your machine), 5. Pledge transaction checked, 6. Pledge confirmed on Cardano (1 to 3 minutes), 7. Loan disbursed.

Refresh the page to see progress.

### 16e. Bank B: the second loan is refused

As the exporter, ask **Bank B** for invoice finance on the same bill. In Bank B's console the request shows as **already financed**: Midnight answers yes, and does not say by which bank.

### 16f. Importer, settlement and verify

Set up the importer's wallet ([step 17](#step-17-set-up-the-importers-wallet)). The exporter lists the title for sale to the importer; the importer buys it with tUSD-D in one transaction (atomic swap: Bank A is repaid first, the exporter gets the rest, the title moves to the importer). Finally anyone can check the title at http://localhost:3000/verify with its title ID.

## Step 17. Set up the importer's wallet

The importer is the only party with a wallet of their own.

1. Install the **Lace** wallet extension in your browser (lace.io) and create a wallet. Write its recovery phrase down offline. It is a test wallet: never use it for real funds.
2. In Lace, Settings, Network: choose **Preprod**. Not Preview (its addresses look the same), and not mainnet.
3. Copy the wallet's address and request tADA at the [Cardano Preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet) (network: Preprod). Wait until Lace shows a balance. An empty wallet is refused.
4. In the web app, sign in as the importer, open **Wallet**, connect Lace and link the wallet.
5. On the same page, click **Request test tUSD-D from Bank C (Hamburg)**. Bank C mints test dollars to the wallet in a Cardano transaction. The balance shows once it is confirmed. (This needs Bank C running with `DEMO_MODE=true`, `WEB_ORIGIN` and `CARDANO_MEMBER_KEY_FILE` set: step 11.)

## The next time you start it

Nothing needs to be created again. Start Docker Desktop, then:

```powershell
pnpm infra:up
```

Then the six programs of [step 13](#step-13-start-everything), and wait for each `/readyz`.

After a `git pull`:

```powershell
pnpm install
pnpm build
pnpm --filter @clearshade/api db:migrate
pnpm --filter @clearshade/bank-node db:migrate --bank a
pnpm --filter @clearshade/bank-node db:migrate --bank b
pnpm --filter @clearshade/bank-node db:migrate --bank c
```

Migrations change nothing when there is nothing new.

To stop: press Ctrl+C in each terminal, then `pnpm infra:down` (your data is kept).

## Screens that are expected to show an error

These are known gaps of the hackathon build, not problems with your setup:

| Screen | What it shows | Why |
| --- | --- | --- |
| Admin, Members, **Midnight members** tab | "The Midnight members could not be loaded" | Deliberate. The member list lives on the Midnight contract and the platform API does not read it, so it refuses rather than show an empty list. To show that a bank is a member, use its `/readyz` (`"member":true`) |
| Admin, Registry, **Prepared changes** | "Prepared changes could not be loaded" | That screen was designed before its API existed. Registry changes are made with `pnpm registry:update` (step 9) |
| Admin, **Health**, Midnight rows | May show the local network | The platform's health page checks the Midnight addresses in `.env`. With step 4e done they point at Preview |

## Troubleshooting

### While setting up

| What you see | Cause | What to do |
| --- | --- | --- |
| `ERR_PNPM_UNSUPPORTED_ENGINE` | Not on Node 22 | `fnm use 22` (Windows, macOS) or `nvm use 22` (Linux), then try again |
| `pnpm` is not recognised | Corepack not enabled | `corepack enable`, or type `corepack pnpm` |
| `port is already allocated` or `password authentication failed` on 5432 | Another PostgreSQL (for example the Windows service `postgresql-x64-17`) already uses 5432 | Set `POSTGRES_PORT=5433` and use 5433 in every database URL in `.env` and in the three bank files. Do not stop the other PostgreSQL |
| `password authentication failed for user "bank_a"` (or `clearshade_app`) | The database roles were made with older passwords | Make `.env` and the bank files agree, then `pnpm infra:reset` (deletes local data) and repeat from step 5 |
| `the role clearshade_worker does not exist` | The database was made before `CLEARSHADE_WORKER_PASSWORD` was set | `pnpm infra:reset`, with the password set |
| The worker stops at once: `Cannot find module …/apps/api/dist/…` or `The worker could not start` | The project was not built | `pnpm build` (step 6) |
| The worker stops: the sanctions manifest is not found | It was started from another folder | Start it with the command of step 13, from the repository root |
| Bank console shows no page, only JSON | `CONSOLE_DIST` not set, or the console not built | Set `CONSOLE_DIST=../bank-console/dist` and run `pnpm build` |
| A bank node exits and names a variable or a file | That line or file is missing or wrong | Fix exactly what it names. It never prints a secret value |

### While using it

| What you see | Cause | What to do |
| --- | --- | --- |
| Everything works but nothing appears on Cardano; sign-in has fictional users with no password | The web app runs its stand-in | Set `NEXT_PUBLIC_API_URL=http://localhost:4000` in `.env` (step 4d) and restart the web app |
| Issue: *"Your carrier key is not in the consortium registry"* | The registry names another key for `DEMO` | Step 9. If a teammate updated it since, do step 9 again |
| A title stays *Submitted*: *"The time to send this transaction has run out"* | The worker was not running when it was signed | Start the worker and issue again. Nothing was written on chain |
| AI check: *"The documents could not be read this time"* | The AI call failed. With Anthropic, usually no credit, or a Gemini key in the Anthropic setting | Check `AI_PROVIDER` and its key (step 4f). The documents stay stored: run the check again |
| AI check fails the amount rule | The invoice and the LC terms come from different shipments | Upload the four documents of one shipment (step 16b) |
| Bank: "Midnight claim registered: Failed. Your node stopped here and needs its operator" | Usually the prover keys are missing (step 10), or the loan was approved while the wallet was still syncing | Fix the cause, then resume the loan as below |
| `/readyz` of a bank: `"member":false` | The bank's `member-secret.hex` is not the registered one | Copy it again from the team bundle (step 3) |
| `/readyz`: `lowDust:true` | The bank's Midnight wallet is low on DUST | Ask the team: the consortium wallet sends tNIGHT, which generates DUST (SETUP.md §5) |
| Verify page: "The chain could not be read" / too many chain requests | The public Koios tier is used up | Put a free token from [koios.rest](https://koios.rest) in `KOIOS_API_TOKEN` and restart the web app |
| Lace will not connect, or the faucet "did not arrive" | Lace on Preview, or the faucet sent to Preview | Switch Lace to Preprod; request again with Preprod chosen |
| Three bank consoles sign each other out | Opened as `localhost:410x` | Use `bank-a.localhost:4101` and so on |

### Resuming a bank loan that stopped

When a step fails with an error the node cannot classify, it stops and waits for the operator. There is no retry button, on purpose: retrying blindly could register a claim twice. After fixing the cause:

1. Find the stopped loan (for Bank A; use `bank_b` or `bank_c` for the others):
   ```powershell
   docker exec clearshade-postgres-1 psql -U postgres -d bank_a -c "select id, step, last_error from sagas where state='alert'"
   ```
2. Put it back to running, with its `id` from the first command:
   ```powershell
   docker exec clearshade-postgres-1 psql -U postgres -d bank_a -c "update sagas set state='running', attempts=0, last_error=null, next_attempt_at=now(), version=version+1 where id='<id>' and state='alert'"
   ```
   It must answer `UPDATE 1`.
3. Restart that bank node. On start it picks the loan up. The claim step looks at the chain first, so a claim that did land is not registered twice.

## Start again from scratch

This deletes every local database and all local data. Keys in `.keys/` are kept.

```powershell
pnpm infra:reset
```

Then repeat from [step 5](#step-5-start-the-docker-services). After a reset the platform seed makes a **new** carrier custody key, so step 9 (the registry update) is needed again, and the banks' officers and API keys are new too.
