# ClearShade

[![CI](https://github.com/JaninduRSD/BlockChainHack/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/JaninduRSD/BlockChainHack/actions/workflows/ci.yml)

**One title per shipment. One loan per title.**

[Watch the demo](https://github.com/JaninduRSD/BlockChainHack/blob/main/demo.mp4)

https://github.com/JaninduRSD/BlockChainHack/blob/main/demo.mp4

The longer technical explanation is [technical-explaination.mp4](https://github.com/JaninduRSD/BlockChainHack/blob/main/technical-explaination.mp4).

ClearShade turns a shipment's bill of lading into a digital title that a bank can check, pledge and settle against, so no two member banks can finance the same cargo. The title and its settlement live on **Cardano**, which shows publicly that a title is pledged but not to whom. **Midnight** lets member banks see that a shipment is already financed without seeing each other's loans.

Built for **UniHack 2026**, Sri Lanka's Cardano and Midnight hackathon.

> **Status:** runnable on the test networks, as of 13 December 2026. The contracts are deployed and frozen. The web app, API, worker and three bank nodes run locally against Cardano Preprod and Midnight Preview. The demo transaction table is still empty. The walkthrough is [demo.mp4](https://github.com/JaninduRSD/BlockChainHack/blob/main/demo.mp4) at the top of this page. See [Project status](#project-status).
>
> **For reviewers:** this page explains the idea. [Run it](docs/RUN.md) starts the product. The [technical design](docs/DESIGN.md) gives the contracts, the cross-chain protocol, the API and the threat model in full, and the [build plan](docs/BUILD-PLAN.md) shows how it was delivered. Three reference documents go with them: the [contracts reference](docs/CONTRACTS.md) (what is deployed, each validator's types and rules, the tests), the [API reference](docs/API.md) and the [adoption brief](docs/ADOPTION.md) (who it is for, who pays, how it rolls out). The [setup reference](docs/SETUP.md) covers Windows, WSL and a first deploy.

## Contents

- [The problem](#the-problem)
- [What ClearShade does](#what-clearshade-does)
- [How it works: one shipment](#how-it-works-one-shipment)
- [Demo on the test networks](#demo-on-the-test-networks)
- [Why blockchain, and why Cardano and Midnight](#why-blockchain-and-why-cardano-and-midnight)
- [What each chain reveals](#what-each-chain-reveals)
- [Architecture](#architecture)
- [How it fits real trade](#how-it-fits-real-trade)
- [How ClearShade compares](#how-clearshade-compares)
- [Demo limits](#demo-limits)
- [Tech stack](#tech-stack)
- [Project status](#project-status)
- [Set it up locally](#set-it-up-locally)
- [Licence](#licence)

## The problem

When an exporter ships goods, the shipping line issues a **bill of lading**: the document that controls the cargo. Banks lend to exporters against it, because whoever holds the bill can claim the goods.

Today that bill is still mostly paper, couriered between banks over several days. Banks cannot see each other's loans, so a dishonest borrower can pledge the same shipment to several lenders. Large frauds have worked exactly this way. In Singapore, Hin Leong (2020) left about US$3.85 billion owed to 23 banks, and the Qingdao metals case (2014) pledged the same stock many times over (figures approximate).

Banks respond by checking slowly, charging more, or refusing small exporters altogether. That hurts the businesses, such as Sri Lankan tea and apparel exporters, that most need fast trade finance.

## What ClearShade does

| Feature | What it means |
| --- | --- |
| **Digital title from an approved carrier** | Only an approved shipping line can issue a title, and each title is a unique token. If the same bill were issued twice, the financing check would still stop a second loan. |
| **Title held by a smart contract** | The token never sits in an ordinary wallet. A contract holds it and records the current holder, and every action is checked against the contract's rules. |
| **Pledge lock** | When a bank chooses to secure its loan with the title, the title is locked to a one-time key that only that bank holds. It cannot be transferred, sold or surrendered without that key. If the loan is not repaid by the agreed date, the bank can take the title. |
| **Private financing registry** | Before lending, a bank checks and registers its claim in one step, called from its own loan system, whether it pledges the title or lends on its usual documents. Other banks learn only that the shipment is already financed, never who lent, to whom, or how much. Claims expire unless renewed, and no claim can last more than a year. |
| **AI document check** | AI reads the invoice, packing list, bill of lading and letter-of-credit terms, and each value it extracts is checked against the document text. Fixed rules then decide pass or fail. The checker signs its report, and the report's fingerprint (hash) is stored on-chain when the bank pledges. |
| **Two ways to settle** | **Bank-confirmed release:** the exporter first approves the sale terms, the importer pays through normal banking, and the exporter and both banks then sign the title over. Only a fingerprint of the terms goes on-chain. **Atomic swap:** payment and title move in one transaction, with the lending bank repaid first. |

Nobody needs to hold cryptocurrency. Exporters and shipping lines use a normal login, banks sign from their own systems, and only the importer uses a wallet.

## How it works: one shipment

A tea exporter in Colombo sells one container to an importer in Hamburg. Bank A lends against it, and then Bank B is asked to lend again on the same cargo.

1. **Issue.** The shipping line issues one title token straight into the title contract, with the exporter recorded as holder.
2. **Document check.** The exporter uploads the trade documents. The AI check returns a signed report: pass, or a list of what to fix.
3. **Financing and pledge.** Bank A registers its claim privately on Midnight. It then pledges the title on Cardano to a one-time key, recording the AI report hash, and pays the loan.
4. **Second financing is blocked.** The exporter asks Bank B for invoice finance on the same shipment, without showing the title. Bank B computes the shipment's key from the carrier and bill number, and the Midnight registry tells it the shipment is already financed, without saying by whom. The exporter's attempt to move the title to Bank B is also rejected by the Cardano contract.
5. **Settlement.** The importer pays. Bank A is repaid first, the exporter receives the rest, and the title moves to the importer. Bank A then releases its claim.
6. **Close-out.** The importer surrenders the title to the shipping line, which co-signs, and the token is retired. Delivery, customs and port release continue as today.

A bank does not have to pledge the title. It can lend on its usual documents and only register its claim. Then Cardano still shows the title as not pledged, and only the Midnight registry stops a second bank. Each bank checks that documents are genuine through its own process, as it does today.

![Sequence diagram: one shipment from issue to close-out](docs/images/sequence.svg)

*Blue steps are public on Cardano, purple steps are private on Midnight, grey steps are off-chain and red marks a refusal.*

## Demo on the test networks

Both tables below are written by `pnpm docs:gen`: the contracts from the deployment files, the transactions from `docs/demo-run.json`. CI fails if a table and its file disagree.

**Deployed contracts.** The [contracts reference](docs/CONTRACTS.md#3-deployed-on-preprod) adds the reference scripts and the parameters.

<!-- BEGIN GENERATED: deployed-contracts -->

| Contract | Network | Policy ID (also the script hash) | Address |
| --- | --- | --- | --- |
| Member registry | Cardano Preprod | `baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd` | [`addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g`](https://preprod.cardanoscan.io/address/addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g) |
| Title | Cardano Preprod | `2b15e40fe57ac1e9ac87de38f0f230e58bf91ae8c080a20eae07c47c` | [`addr_test1wq43teq0u4avr6dvsl0r3u8jxrjch7g6arqgpgsw4cruglq9lwskx`](https://preprod.cardanoscan.io/address/addr_test1wq43teq0u4avr6dvsl0r3u8jxrjch7g6arqgpgsw4cruglq9lwskx) |
| Test deposit token (tUSD-D) | Cardano Preprod | `16820ae274e55ff75ec47c12e49d29c5310ba9a8b459ef59bc14141c` | None: it is a minting policy only |
| Financing registry | Midnight Preview | — | `1f0606c026e230df537736b2e6d5c9b6bdcf3bea888313a038946c2f39d3629c` |

<!-- END GENERATED: deployed-contracts -->

**Demo transactions.** This lists one full run of the steps above on the frozen validators, with a link for every transaction. The step that the contract refuses has no transaction, so it shows the error text.

<!-- BEGIN GENERATED: demo-run -->

The final run has not happened yet. This table is filled from `docs/demo-run.json` once it has.

<!-- END GENERATED: demo-run -->

## Why blockchain, and why Cardano and Midnight

Banks, shipping lines and traders compete with each other. None of them will let a rival run the single database that decides who owns the cargo. Each chain does a job the other cannot:

| Need | Why a shared database is not enough | How ClearShade solves it |
| --- | --- | --- |
| A title only an approved carrier can issue, whose owner anyone can check | Whoever runs the database can edit it | **Cardano:** a minting policy that only approved carriers can use, and a public verify page |
| A pledged title must not move without the lender | An operator can change or skip its own rules | **Cardano:** the smart contract rejects the transaction itself |
| Payment and title must change hands together | Needs a trusted escrow agent | **Cardano:** one transaction pays every party and moves the title, or nothing happens |
| Banks must see that a shipment is financed without seeing each other's loans | Banks cannot share client data with rivals | **Midnight:** zero-knowledge proofs; each bank's data stays in its own node |

Remove either chain and a core feature stops working.

## What each chain reveals

ClearShade is private about who lent what, but not about everything. Mode A is bank-confirmed release and Mode B is the atomic swap.

| Information | Who can see it |
| --- | --- |
| That a title exists, its current holder and its status (issued, pledged, surrendered) | Anyone, on Cardano |
| That a title is pledged | Anyone, on Cardano |
| Which bank the title is pledged to | The lending bank, and the platform operator that relayed the request. Not the public or other banks: the pledge uses a one-time key |
| Roughly how long the loan runs | Anyone, on Cardano: a pledge shows when the bank may enforce it, rounded to a week (to an hour in the demo, so enforcement can be shown live) |
| That a shipment has an active financing claim | Only member banks, because only they can compute the shipment's key on Midnight |
| Which bank lent, to which client, the amount and the terms | Only the lending bank, in its own node |
| Payment amounts in Mode A | Only the exporter and the banks involved; on-chain there is only a fingerprint of the terms |
| The importer's bank in Mode A | Anyone, on Cardano: its known key signs the release |
| Payment amounts in Mode B | **Anyone, on Cardano:** the atomic swap shows the repayment and the remainder |
| Document contents | Only the parties to the trade; on-chain there are only hashes |

Banks that want the amounts kept private use Mode A.

## Architecture

![Architecture diagram: users, web app, services and the two test networks](docs/images/architecture.svg)

| Layer | Parts |
| --- | --- |
| Users | Shipping line, exporter, importer, bank officer, plus existing bank and carrier systems |
| Web app | Role screens and a public verify page, a public API with one API key per caller, wallet connection for the importer, a bank console |
| Services | Cardano transaction service, AI document check, and one bank node per bank |
| Test networks | **Cardano Preprod:** three Aiken contracts: a member registry (approved carriers and banks, identified by its own one-of-a-kind token), the title contract (issue, holder, pledge lock, listing and settlement) and a test deposit token. **Midnight Preview:** a Compact financing registry. |

**Contract rules that keep the pledge lock tight.**

- New titles can only be minted straight into the title contract, never into an ordinary wallet.
- Every action checks that the title returns to the contract with only the fields that action may change, so a transfer cannot quietly clear a pledge.
- A pledged title put up for sale keeps its pledge on the listing, and cancelling the sale restores it.
- If the loan is not repaid by the agreed date, the lending bank alone can take the title, and it can cancel a sale listing that has gone stale.
- A bank-confirmed release needs the exporter's signature as well as both banks', so the banks cannot release the title without the exporter.
- Each payment is tagged with the listing it pays for, so one payment cannot settle two titles.
- The title contract holds only the title token and ADA, so nobody can block it by sending it unwanted tokens.

**Linking the two chains.** There is no trustless bridge between Cardano and Midnight yet, so five rules tie them together:

1. Each chain uses a different hash. Midnight identifies the shipment by a key only member banks can compute. Cardano stores only a claim commitment, which only the lending bank can match to its Midnight claim.
2. A bank pledges a title on Cardano only after its claim is registered on Midnight.
3. Pledges go to a one-time key for each loan, not to the bank's known key.
4. Each bank node holds separate keys for each chain, and checks every transaction against the bank's own records before signing.
5. A pledge must never outlive its claim. A pledge transaction is valid for only 10 minutes, a bank gives up its claim only once the chain shows the pledge did not happen or has ended, and bank nodes renew claims automatically while a title is pledged.

The Midnight key is computed from a secret shared only by member banks, the carrier code and the normalised bill number. The shipping line writes a fingerprint of the bill number into the title on Cardano, and banks check the number against it before computing the key. A slightly altered copy of the bill therefore cannot pass as a new shipment.

## How it fits real trade

- **No crypto for users.** Exporters and shipping lines log in normally, banks sign from their own nodes, and bank-confirmed release settles in ordinary money.
- **Plugs into existing systems.** Banks and shipping lines call a public API from their own software instead of adopting a new app.
- **Follows existing practice.** Bank-confirmed release is a digital version of documents against payment (URC 522), and the API follows the style of the DCSA electronic bill of lading standards.
- **Leaves government systems alone.** Customs (ASYCUDA) and port release continue exactly as today.

## How ClearShade compares

| Existing system | What it does | What ClearShade adds |
| --- | --- | --- |
| TradeTrust (Singapore IMDA) | Verifies trade documents and transfers electronic bills of lading | Pledge lock, private financing registry, atomic settlement |
| CargoX | Transfers electronic bills of lading on a public blockchain | Bank-side financing checks and pledge enforcement |
| ABS Trade Finance Registry (Singapore) | Warns banks about possible duplicate financing | Refuses a second claim by any member bank before it lends, locks the title on-chain, and keeps each bank's data private |

## Demo limits

This is a hackathon build. The production design would change these points:

| In the demo | In production |
| --- | --- |
| The service holds the exporter's and carrier's keys (**demo custody**), so whoever controls the service can move their titles | Each party holds its own keys, in its own wallet or hardware security module |
| The member registry is changed by a 2-of-3 multisig whose keys the team holds | The same multisig, with keys held by separate member institutions |
| Cardano does not check that a pledge's one-time key belongs to a member bank; the Midnight claim and the bank's own checks cover this | The same, plus a member-only proof on Cardano |
| A carrier could issue two titles for one bill. The Midnight check still stops a second loan, and carriers are known, accountable members | A carrier-side uniqueness registry |
| A freight forwarder's house bill and the ocean carrier's master bill for the same cargo give two different keys | Extra keys per container number |
| A member bank could register a claim without lending to block a rival's client. A claim lasts at most a year, and the network's auditor can identify the bank behind any claim | The same, under a formal dispute process |
| The platform operator knows which bank an exporter asked for finance, because it relays the request and holds the exporter's key | Exporters hold their own keys and send requests to banks directly |
| A bank that lends without checking the registry is not stopped by Midnight; the consortium rule "register before you lend" is a membership obligation | The same, backed by the membership agreement |
| The atomic swap shows payment amounts publicly | Mode A for private amounts, or confidential payment tokens |
| The AI check advises the bank; it never approves a loan | The same |
| A bank lending without a title relies on its own check that the bill of lading is genuine; a forged bill number gives a different key | The same, plus carrier verification through carrier or aggregator APIs |
| One claim per shipment, so a second legitimate financing (pre- and post-shipment, syndicated loans) is refused | Claims per financing stage, or the first lender's consent |
| The local demo is served over `http://localhost`, without TLS | HTTPS everywhere |
| A bank node keeps its claim secrets and nonces in its own database, and its wallet seed, member secret and one-time key root in owner-only files | A KMS or hardware security module holds them, and the node asks it to sign |

Everything runs on test networks. The deposit token (tUSD-D) is a test token with no value.

## Tech stack

| Part | Technology |
| --- | --- |
| Cardano smart contracts | Aiken (Plutus V3) |
| Cardano transactions | Mesh SDK and Koios, on the Preprod test network |
| Importer wallet | Lace or Eternl (CIP-30) |
| Midnight smart contract | Compact, Midnight.js and a local proof server |
| Web app | Next.js, TypeScript, Tailwind |
| API, worker and bank nodes | Fastify, PostgreSQL, a job queue, all TypeScript |
| AI document check | Claude reads the documents into a fixed format; rules in TypeScript decide |
| Quality | Contract tests for every rule, end-to-end tests, CI on every push |

## Project status

As of 12 December 2026. "Done" means it is on the main branch and its tests pass in CI.

| Part | Status |
| --- | --- |
| Design and architecture | Done ([design](docs/DESIGN.md), [build plan](docs/BUILD-PLAN.md)) |
| Cardano contracts | Done. Registry, title and tUSD-D are tested and [deployed on Preprod](#demo-on-the-test-networks). The validators are frozen |
| Midnight financing registry | Done. Deployed on Preview with the three banks; register, refusal and release were smoked. Renewal on Preview was not part of that smoke |
| Web app and bank console | Done against the platform API and each bank node. With no API URL set, the web app still answers itself so the screens can be shown offline |
| API, worker and bank nodes | Done. The worker confirms a Pledge by marking the financing request it was built for. An organisation can register a signed webhook; bank nodes still poll the feed |
| AI document check | Done. Rules decide; hidden text is reported beside the signed report |
| Security review | Done ([review](docs/SECURITY-REVIEW.md)) |
| Final run on the test networks | Not run as one demo. The [demo transactions](#demo-on-the-test-networks) stay empty until that run |
| Playwright smoke | Done for the portals and the three bank consoles (`pnpm e2e:smoke`). A full chain walk is still the manual demo, because one run spends test funds |
| Demo video | [demo.mp4](https://github.com/JaninduRSD/BlockChainHack/blob/main/demo.mp4), with [technical-explaination.mp4](https://github.com/JaninduRSD/BlockChainHack/blob/main/technical-explaination.mp4) |

## Set it up locally

Everything below runs on test networks. Never commit `.env`, `.keys/`, seed phrases or API keys. Windows, WSL and a first contract deploy are in [docs/SETUP.md](docs/SETUP.md). The same start path, shorter, is [docs/RUN.md](docs/RUN.md).

### Tools

| Tool | Version |
| --- | --- |
| Node.js | 22.12 or later. Not 23 or 24. `.nvmrc` says 22. `fnm` or `nvm` can install it |
| pnpm | 10, through Corepack (`corepack enable`) |
| Docker | Current, with the engine running |

If something else already listens on port 5432, set `POSTGRES_PORT=5433` in `.env` and use `5433` in every database URL.

### 1. Install

From the repository root:

```bash
corepack enable
corepack pnpm install
cp .env.example .env
```

### 2. Local secrets (you generate these)

Nothing here is issued by Cardano or Midnight. Make a fresh value for each (`openssl rand -base64 32`):

- `POSTGRES_PASSWORD`
- `CLEARSHADE_OWNER_PASSWORD`, `CLEARSHADE_APP_PASSWORD`, `CLEARSHADE_WORKER_PASSWORD`
- `BANK_A_DB_PASSWORD`, `BANK_B_DB_PASSWORD`, `BANK_C_DB_PASSWORD`
- `SESSION_SECRET`, `CUSTODY_MASTER_KEY`, `DOCUMENT_ENCRYPTION_KEY`

Put the same passwords into `DATABASE_URL`, `DATABASE_MIGRATION_URL` and `WORKER_DATABASE_URL`, and point those URLs at `127.0.0.1` and your `POSTGRES_PORT`.

Set `DEMO_MODE=true`. That is what shows the four one-click organisation buttons on the sign-in page.

The checker key signs AI reports. Generate it once and copy the printed public key into both `CHECKER_PUBLIC_KEY` and `NEXT_PUBLIC_CHECKER_PUBLIC_KEY`. Copy the secret it writes under `.keys/checker/` into `CHECKER_ED25519_SECRET`:

```bash
corepack pnpm checker:key
```

### 3. API keys you have to obtain

| Key | Where it goes | Where to get it |
| --- | --- | --- |
| Anthropic | `ANTHROPIC_API_KEY`, with `AI_PROVIDER=anthropic` | [Anthropic console](https://console.anthropic.com/settings/keys). The account needs credit. Without it, documents are stored and the check is marked failed. Invoice finance does not need a completed check. A pledge does. `ANTHROPIC_MODEL=claude-haiku-5-5` is enough for the demo |
| Gemini, instead of Anthropic | `GEMINI_API_KEY`, with `AI_PROVIDER=gemini` and `GEMINI_MODEL` set to a model id | [Google AI Studio](https://aistudio.google.com/apikey) |
| Koios, optional but needed once the public tier is used up | `KOIOS_API_TOKEN` | A free token from [Koios](https://koios.rest). The public Preprod API needs no account until it answers `Exceeded Tier Limit`. The verify page and the consortium member list read the chain through the web app, which sends this token upstream and never to the browser. Leave it empty to use the public tier |
| Cardano Preprod ada | the fee-sponsor key under `.keys/preprod/` | [Preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). Only if you submit transactions. Reading a title does not spend ada |

Koios is the chain API. Blockfrost is not used: it stopped new accounts and is closing Preprod.

There is no Midnight API key. The proof server is the local Docker container. Bank wallets sync against Midnight Preview using seeds created on this machine.

### 4. Cardano and Midnight key files

```bash
corepack pnpm keys:generate -- --network preprod
```

That writes gitignored keys under `.keys/preprod/` (admins, fee sponsor, and the roles the deploy scripts name). Fund the fee sponsor from the Preprod faucet before any transaction.

The contracts in the table above are already deployed. A reviewer does not deploy them again.

`pnpm --filter @clearshade/api db:seed` creates the demo carrier's custody key. A new seed is a new key. Issuing a title then fails with "not in the consortium registry" until that key's hash replaces the on-chain `DEMO` carrier. Two of the three admin keys from `keys:generate` must sign that change:

```bash
corepack pnpm registry:update -- --network preprod --datum <datum.json> --admin admin-1 --admin admin-2
```

The datum file is the current registry with the DEMO carrier hash replaced. [docs/SETUP.md](docs/SETUP.md) has the exact steps. If you were given an existing `.keys/` tree by the team, use that instead of generating a second set, or the on-chain registry will not match.

### 5. Database, proof server and seed

```bash
corepack pnpm infra:up
corepack pnpm --filter @clearshade/api db:migrate
corepack pnpm --filter @clearshade/api db:seed
```

`infra:up` starts PostgreSQL and the Midnight proof server on `127.0.0.1:6300`. The proof server has to stay up for a bank to register a financing claim.

The seed writes the platform password to `.keys/platform/seed-demo-password`. The same password signs in `carrier@demo.clearshade.test`, `exporter@demo.clearshade.test`, `importer@demo.clearshade.test` and `admin@demo.clearshade.test`.

Copy `apps/bank-node/.env.example` to `.env.bank-a`, `.env.bank-b` and `.env.bank-c`. Point each `DATABASE_URL` at that bank's database on the same Postgres port, and set `DEMO_MODE=true` in each file. Then:

```bash
for bank in a b c; do
  corepack pnpm --filter @clearshade/bank-node db:migrate -- --bank "$bank"
  corepack pnpm --filter @clearshade/bank-node seed -- --bank "$bank"
done
```

Each officer email and password is written once to `.keys/bank-a/officer-seed.txt` (and `bank-b`, `bank-c`). The seed also writes that bank's Midnight seed, member secret and pepper under `.keys/bank-*`. Those files are gitignored.

### 6. Start it

Six terminals, from the repository root, on Node 22:

```bash
corepack pnpm --filter @clearshade/api dev
corepack pnpm exec tsx watch --env-file=.env apps/worker/src/runtime/main.ts
corepack pnpm --filter @clearshade/web dev
corepack pnpm --filter @clearshade/bank-node dev:a
corepack pnpm --filter @clearshade/bank-node dev:b
corepack pnpm --filter @clearshade/bank-node dev:c
```

Bank nodes need a minute while their Midnight wallets sync. Wait until each `/readyz` says `"status":"ready"`.

| What | Address |
| --- | --- |
| Web | http://localhost:3000/sign-in |
| API | http://127.0.0.1:4000/readyz |
| Worker | http://127.0.0.1:4100/readyz |
| Bank A | http://bank-a.localhost:4101 |
| Bank B | http://bank-b.localhost:4102 |
| Bank C | http://bank-c.localhost:4103 |
| Verify, no login | http://localhost:3000/verify |

Open the bank consoles as `bank-a.localhost`, not `localhost:4101`. Browsers do not keep cookies apart by port, so three banks on `localhost` share one session.

### 7. Walk one shipment

Use fictional documents only.

1. **Carrier.** Issue a title. The bill number and the PDF stay off-chain. Cardano receives salted hashes.
2. **Exporter.** Open the title. Upload an invoice and request invoice finance from one bank, or upload the documents, run the check, and pledge. Ask one bank at a time.
3. **That bank.** Sign in on its console and open the request. Due diligence is read by the bank's own node. Invoice finance does not include the exporter's name or a title id.
4. **The other lending bank.** The same bill comes back as already financed, and Midnight does not name the first bank.
5. **Importer.** Connect Lace or Eternl on **Cardano Preprod** (not Preview, and not an empty wallet). Link the wallet on the Wallet page. Offers appear only after a listing on Cardano names that key.
6. **Verify.** http://localhost:3000/verify with the title id. If it says the chain could not be read and "too many chain requests", the public Koios tier is used up: set `KOIOS_API_TOKEN` and restart the web app.

### 8. Smoke test

With the six processes up:

```bash
corepack pnpm --filter @clearshade/e2e exec playwright install chromium
corepack pnpm e2e:smoke
```

### If it will not start

| What you see | What to do |
| --- | --- |
| Postgres rejected on port 5432 | Set `POSTGRES_PORT=5433` and the same port in every URL, then `pnpm infra:up` again |
| Bank `/readyz` says the Midnight wallet is unavailable | Wait for sync, and confirm the proof server is on port 6300 |
| Issue says the carrier key is not in the registry | The seed created a new custody key. Update the on-chain DEMO carrier, or restore the `.keys/` tree that matches the deployment |
| The document check fails at once | The Anthropic or Gemini account has no credit. Invoice finance still works |
| "The chain could not be read" / too many chain requests | Set `KOIOS_API_TOKEN` from [Koios](https://koios.rest) and restart the web app |
| Lace will not connect | Switch the wallet to Preprod and wait until it shows a balance |
| Bank cookies overwrite each other | Use `bank-a.localhost`, `bank-b.localhost` and `bank-c.localhost` |

## Licence

[Apache License 2.0](LICENSE).
