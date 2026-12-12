# Run ClearShade

This is the path that starts the product a reviewer can click through. It uses **Cardano Preprod** and **Midnight Preview**. Nothing here has real value. Never commit `.env`, `.keys/`, seed phrases or API keys.

The longer reference, including Windows, WSL and a first contract deploy, is [SETUP.md](SETUP.md). Contracts are already deployed. A reviewer does not deploy them again.

## What you need

| Tool | Version |
| --- | --- |
| Node.js | 22.12 or later, not 23 or 24 |
| pnpm | 10, through Corepack (`corepack enable`) |
| Docker | Current, with the engine running |

On macOS, `fnm` or `nvm` can install Node 22. If something else already listens on port 5432, set `POSTGRES_PORT=5433` in `.env` and use `5433` in every database URL below.

## 1. Install and configure

From the repository root:

```bash
corepack enable
corepack pnpm install
cp .env.example .env
```

Fill these in `.env` with fresh random values (`openssl rand -base64 24`):

- `POSTGRES_PASSWORD`
- `CLEARSHADE_OWNER_PASSWORD`, `CLEARSHADE_APP_PASSWORD`, `CLEARSHADE_WORKER_PASSWORD`
- `BANK_A_DB_PASSWORD`, `BANK_B_DB_PASSWORD`, `BANK_C_DB_PASSWORD`
- `SESSION_SECRET` (32 bytes, base64)

Put the same passwords into `DATABASE_URL`, `DATABASE_MIGRATION_URL` and `WORKER_DATABASE_URL`. Point them at `127.0.0.1` and `POSTGRES_PORT`.

Set these so the demo screens and the document check work:

```bash
DEMO_MODE=true
ANTHROPIC_API_KEY=<a key with credits>
ANTHROPIC_MODEL=claude-haiku-5-5
```

`DEMO_MODE=true` is what shows the four one-click demo users on the sign-in page. The AI check calls Anthropic. With no credits the documents stay stored and the check is marked failed. Invoice finance does not need a completed check. A pledge does.

Generate the checker key once, and copy the printed public key into `CHECKER_PUBLIC_KEY` and `NEXT_PUBLIC_CHECKER_PUBLIC_KEY`:

```bash
corepack pnpm checker:key
```

## 2. Database, proof server and seed

```bash
corepack pnpm infra:up
corepack pnpm --filter @clearshade/api db:migrate
corepack pnpm --filter @clearshade/api db:seed
```

`infra:up` starts PostgreSQL and the Midnight proof server on `127.0.0.1:6300`. The proof server must stay up for any bank to register a financing claim.

Seed writes the demo password to `.keys/platform/seed-demo-password` and each bank officer password to `.keys/bank-a/officer-seed.txt` (and `bank-b`, `bank-c`). Those files are gitignored. The same platform password signs in the carrier, exporter, importer and consortium admin.

Migrate and seed each bank node once:

```bash
for bank in a b c; do
  corepack pnpm --filter @clearshade/bank-node db:migrate -- --bank "$bank"
  corepack pnpm --filter @clearshade/bank-node seed -- --bank "$bank"
done
```

Copy `apps/bank-node/.env.example` to `.env.bank-a`, `.env.bank-b` and `.env.bank-c` if those files are missing, and point each `DATABASE_URL` at that bank's database on the same Postgres port. The checked-in example names the variables.

## 3. Start the processes

Use six terminals, all from the repository root, all on Node 22.

```bash
corepack pnpm --filter @clearshade/api dev
corepack pnpm exec tsx watch --env-file=.env apps/worker/src/runtime/main.ts
corepack pnpm --filter @clearshade/web dev
corepack pnpm --filter @clearshade/bank-node dev:a
corepack pnpm --filter @clearshade/bank-node dev:b
corepack pnpm --filter @clearshade/bank-node dev:c
```

Bank nodes need a minute after start while their Midnight wallets sync. Wait until each `/readyz` says `"status":"ready"`.

| What | Address | Ready check |
| --- | --- | --- |
| Web portal | http://localhost:3000 | http://localhost:3000/sign-in |
| Platform API | http://127.0.0.1:4000 | http://127.0.0.1:4000/readyz |
| Worker | http://127.0.0.1:4100 | http://127.0.0.1:4100/readyz |
| Bank A, lender | http://bank-a.localhost:4101 | http://127.0.0.1:4101/readyz |
| Bank B, lender | http://bank-b.localhost:4102 | http://127.0.0.1:4102/readyz |
| Bank C, importer's bank | http://bank-c.localhost:4103 | http://127.0.0.1:4103/readyz |
| Public verify | http://localhost:3000/verify | No login |

Open the bank consoles as `bank-a.localhost`, not `localhost:4101`. Session cookies are host-only, so three banks in one browser stay separate. Use a different browser profile if a cookie still collides.

## 4. Sign in

**Platform** at http://localhost:3000/sign-in. With `DEMO_MODE=true` the page offers Carrier, Exporter, Importer and Consortium admin. The password in `.keys/platform/seed-demo-password` is the same for the seeded emails `carrier@demo.clearshade.test`, `exporter@demo.clearshade.test`, `importer@demo.clearshade.test` and `admin@demo.clearshade.test`.

**Banks.** Each officer email and password is in that bank's `officer-seed.txt`.

## 5. Walk one shipment

Use fictional documents only.

1. **Carrier.** Issue a title. The bill number, vessel and ports stay off-chain. Cardano receives salted hashes of the bill number and of the PDF. The carrier key must already be the `DEMO` carrier in the Preprod registry. If issue says the key is not in the registry, an admin updates the registry with `pnpm registry:update` (see [SETUP.md](SETUP.md)).
2. **Exporter.** Open the title. Upload the four PDFs (invoice, packing list, bill of lading, LC terms) and run the check, or upload only the invoice and request invoice finance. Ask **one** bank, Bank A or Bank B.
3. **That bank.** Open its console, sign in, and open the request. Due diligence is read by the bank's node from Cardano and Midnight. Approve only when every check that applies has passed. Invoice finance does not include the exporter's name, a title ID, a bill salt or an AI report. The shipment is the carrier code plus the bill number.
4. **The other lending bank.** Ask it for the same bill. Midnight answers that the shipment is already financed, and does not name the first bank.
5. **Importer.** Connect Lace or Eternl on **Cardano Preprod** (not Preview, and not an empty wallet). Fund it from the [Preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). Link the wallet on the Wallet page so a seller can offer a title to the organisation by name. Offers appear only after a listing on Cardano names that wallet's key.
6. **Verify.** http://localhost:3000/verify reads the title from Cardano with no login.

## 6. Playwright smoke

With the six processes up:

```bash
corepack pnpm --filter @clearshade/e2e exec playwright install chromium
corepack pnpm e2e:smoke
```

The smoke signs in as each demo user, opens the verify page, and opens each bank console. It does not submit a chain transaction. If a service is down, it stops before the browser and names the URL. The wallet shim tests in the same run do not need the stack, but the global setup does, so start the stack first.

## If something will not start

| What you see | What to do |
| --- | --- |
| Postgres password rejected on port 5432 | Another Postgres is already there. Set `POSTGRES_PORT=5433` and the same port in every URL, then `pnpm infra:up` again |
| Bank `/readyz` says `midnightWallet` unavailable | Wait for the wallet to finish syncing, and confirm the proof server is on port 6300 |
| Title issue: carrier key is not in the registry | The custody key and the on-chain `DEMO` carrier differ. Update the registry datum. [SETUP.md](SETUP.md) has the command |
| Document check fails at once | The Anthropic account has no credits. Invoice finance still works |
| Lace will not connect | Switch Lace to Preprod and wait until it shows a balance. Preview addresses look the same as Preprod ones |
| Bank cookies overwrite each other | Use `bank-a.localhost`, `bank-b.localhost` and `bank-c.localhost`, not three ports of `localhost` |
