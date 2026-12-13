# ClearShade

[![CI](https://github.com/CoinCeylon/ClearShade/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CoinCeylon/ClearShade/actions/workflows/ci.yml)

**One title per shipment. One loan per title.**

![The ClearShade home page: one cargo, one title, pledged only once](docs/images/clearshade-home.jpg)

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://youtu.be/315cXKdQR7A"><img src="https://img.youtube.com/vi/315cXKdQR7A/maxresdefault.jpg" alt="Watch the ClearShade demo on YouTube" width="100%"></a>
      <br><strong><a href="https://youtu.be/315cXKdQR7A">▶ Demo</a></strong>
    </td>
    <td align="center" width="50%">
      <a href="https://youtu.be/j_D0beyXQNU"><img src="https://img.youtube.com/vi/j_D0beyXQNU/maxresdefault.jpg" alt="Watch the ClearShade introduction on YouTube" width="100%"></a>
      <br><strong><a href="https://youtu.be/j_D0beyXQNU">▶ Introduction</a></strong>
    </td>
  </tr>
</table>

ClearShade turns a shipment's bill of lading into a digital title that a bank can check, pledge and settle against, so no two member banks can finance the same cargo. The title and its settlement live on **Cardano**, which shows publicly that a title is pledged but not to whom. **Midnight** lets member banks see that a shipment is already financed without seeing each other's loans.

Built for **UniHack 2026**, Sri Lanka's Cardano and Midnight hackathon.

> **Status:** runnable on the test networks, as of 13 December 2026. The contracts are deployed and frozen. The web app, API, worker and three bank nodes run locally against Cardano Preprod and Midnight Preview. The demo transaction table is still empty. The [demo video](https://youtu.be/315cXKdQR7A) is at the top of this page. See [Project status](#project-status).
>
> **For reviewers:** this page explains the idea. [Run it](docs/RUN.md) is the step-by-step guide that starts the whole system from an empty machine. The [technical design](docs/DESIGN.md) gives the contracts, the cross-chain protocol, the API and the threat model in full, and the [build plan](docs/BUILD-PLAN.md) shows how it was delivered. Three reference documents go with them: the [contracts reference](docs/CONTRACTS.md) (what is deployed, each validator's types and rules, the tests), the [API reference](docs/API.md) and the [adoption brief](docs/ADOPTION.md) (who it is for, who pays, how it rolls out). The [setup reference](docs/SETUP.md) covers Windows, WSL and a first deploy.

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
| AI document check | Claude or Gemini (`AI_PROVIDER`) reads the documents into a fixed format; rules in TypeScript decide |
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
| Demo video | [Demo](https://youtu.be/315cXKdQR7A) and [introduction](https://youtu.be/j_D0beyXQNU) on YouTube |

## Set it up locally

**The full step-by-step guide is [docs/RUN.md](docs/RUN.md).** It starts from an empty machine and assumes no knowledge of the project: tools, keys, every `.env` value, Docker, the databases, the Midnight prover keys, the three bank nodes, a health check and a walk through one shipment, with Windows (PowerShell) and macOS/Linux commands. Follow it in order.

What it involves, in short:

| Step | What |
| --- | --- |
| Tools | Node 22, pnpm 10 (Corepack), Docker Desktop. On Windows, WSL 2 for the Midnight compiler |
| Keys | The contracts are deployed with the team's keys. The Midnight registry has exactly three member banks and the Cardano registry three admins, so the bank, consortium and Preprod keys come from the team, sent privately. [`.keys.example/`](.keys.example/README.md) shows every file and where it comes from |
| `.env` | Random passwords and secrets, the database port, `NEXT_PUBLIC_API_URL` (without it the web app runs a stand-in), Midnight Preview, and an Anthropic or Gemini key |
| Docker and build | `pnpm infra:up` (PostgreSQL and the Midnight proof server), then `pnpm build` |
| Platform | The checker key, `db:migrate` and `db:seed`. The seed prints each bank's platform API key once |
| Cardano registry | Your seed makes a new carrier key, so the on-chain `DEMO` carrier is updated to it (`pnpm registry:show`, then `pnpm registry:update` with two admin keys) |
| Midnight | The prover keys (about 90 MB, not in git), compiled with Compact 0.37.0 or copied from the team |
| Banks | Three env files in `apps/bank-node/`, their databases and officers |
| Run | Six processes: API, worker, web app, three bank nodes. Each answers `/readyz` |

Never commit `.env`, `.env.bank-*`, `.keys/`, `.data/`, seed phrases or API keys. Deploying the contracts again is not part of running the demo; [docs/SETUP.md](docs/SETUP.md) is the reference for that and for the tools behind it.

| What | Address |
| --- | --- |
| Web | http://localhost:3000/sign-in |
| API | http://127.0.0.1:4000/readyz |
| Worker | http://127.0.0.1:4100/readyz |
| Bank A, B, C | http://bank-a.localhost:4101, http://bank-b.localhost:4102, http://bank-c.localhost:4103 |
| Verify, no login | http://localhost:3000/verify |

## Licence

[Apache License 2.0](LICENSE).
