# ClearShade

**One title per shipment. One loan per title.**

ClearShade turns a shipment's bill of lading into a single digital title that a bank can check, pledge and settle against, so the same cargo cannot be financed twice. The title and its settlement are public on **Cardano**. Who lent what stays private on **Midnight**, while every member bank can still see that a shipment is already financed.

Built for **UniHack 2026**, Sri Lanka's Cardano and Midnight hackathon.

> **Status:** in development. The design below is final; the build starts now. See [Project status](#project-status).

## Contents

- [The problem](#the-problem)
- [What ClearShade does](#what-clearshade-does)
- [How it works: one shipment](#how-it-works-one-shipment)
- [Why blockchain, and why Cardano and Midnight](#why-blockchain-and-why-cardano-and-midnight)
- [Architecture](#architecture)
- [How it fits real trade](#how-it-fits-real-trade)
- [How ClearShade compares](#how-clearshade-compares)
- [Tech stack](#tech-stack)
- [Project status](#project-status)
- [Try it](#try-it)

## The problem

When an exporter ships goods, the shipping line issues a **bill of lading**: the document that controls the cargo. Banks lend to exporters against it, because whoever holds the bill can claim the goods.

Today that bill is still mostly paper, couriered between banks over several days. Banks cannot see each other's loans, so a dishonest borrower can pledge the same shipment to several lenders. Large frauds have worked exactly this way. In Singapore, Hin Leong (2020) left about US$3.85 billion owed to 23 banks, and the Qingdao metals case (2014) pledged the same stock many times over (figures approximate).

Banks respond by checking slowly, charging more, or refusing small exporters altogether. That hurts the businesses, such as Sri Lankan tea and apparel exporters, that most need fast trade finance.

## What ClearShade does

| Feature | What it means |
| --- | --- |
| **One title per bill of lading** | The shipping line issues one token per bill. A second token for the same bill cannot be created. |
| **Title held by a smart contract** | The token sits in a contract that records the current holder. Only the contract's rules can move it. |
| **Pledge lock** | When a bank lends, the title is locked to that bank. It cannot be transferred, sold or surrendered without the bank's signature. |
| **Private financing registry** | Before lending, a bank checks and registers its claim in one step. Other banks learn only that the shipment is already financed, never who lent, to whom, or how much. |
| **AI document check** | AI reads the invoice, packing list, bill of lading and letter-of-credit terms. Fixed rules then decide pass or fail, and a fingerprint (hash) of the report is stored on-chain. |
| **Two ways to settle** | **Bank-confirmed release:** the importer pays through normal banking, then both banks sign the title over. **Atomic swap:** payment and title move in one transaction, with the lending bank repaid first. |

Nobody needs to hold cryptocurrency. Exporters and shipping lines use a normal login, banks sign from their own systems, and only the importer uses a wallet.

## How it works: one shipment

A tea exporter in Colombo sells one container to an importer in Hamburg. Bank A lends against it, and then Bank B is asked to lend again on the same cargo.

1. **Issue.** The shipping line issues one title token, and the exporter is recorded as its holder.
2. **Document check.** The exporter uploads the trade documents. The AI check passes them, or lists what to fix.
3. **Financing and pledge.** Bank A registers its claim privately on Midnight, then locks the title to itself on Cardano and pays the loan.
4. **Second financing is blocked.** Bank B is told the shipment is already financed, without learning by whom. The exporter's attempt to move the title to Bank B is rejected by the contract.
5. **Settlement.** The importer pays. Bank A is repaid first, the exporter receives the rest, and the title moves to the importer. Bank A then releases its claim.
6. **Close-out.** The importer surrenders the title to the shipping line, which co-signs, and the token is retired. Delivery, customs and port release continue as today.

![Sequence diagram: one shipment from issue to close-out](docs/images/sequence.svg)

*Blue steps are public on Cardano, purple steps are private on Midnight, grey steps are off-chain and red marks a refusal.*

## Why blockchain, and why Cardano and Midnight

Banks, shipping lines and traders compete with each other. None of them will let a rival run the single database that decides who owns the cargo. Each chain does a job the other cannot:

| Need | Why a shared database is not enough | How ClearShade solves it |
| --- | --- | --- |
| One title that cannot be copied, and whose owner anyone can check | Whoever runs the database can edit it | **Cardano:** a minting policy that allows exactly one token, and a public verify page |
| A pledged title must not move without the lender | An operator can change or skip its own rules | **Cardano:** the smart contract rejects the transaction itself |
| Payment and title must change hands together | Needs a trusted escrow agent | **Cardano:** one transaction pays every party and moves the title, or nothing happens |
| Banks must see that a shipment is financed without seeing each other's loans | Banks cannot share client data with rivals | **Midnight:** zero-knowledge proofs; each bank's data stays in its own node |

Remove either chain and a core feature stops working.

## Architecture

![Architecture diagram: users, web app, services and the two test networks](docs/images/architecture.svg)

| Layer | Parts |
| --- | --- |
| Users | Shipping line, exporter, importer, bank officer, plus existing bank and carrier systems |
| Web app | Role screens and a public verify page, a public API, wallet connection for the importer, a bank console |
| Services | Cardano transaction service, AI document check, and one bank node per bank |
| Test networks | **Cardano Preprod:** five Aiken contracts (member registry, title policy, title holder, settlement, test deposit token). **Midnight testnet:** a Compact financing registry. |

**Linking the two chains.** There is no trustless bridge between Cardano and Midnight yet, so four rules tie them together:

1. Both chains identify the shipment by the same fingerprint.
2. A bank locks a title on Cardano only after its claim is registered on Midnight.
3. The Midnight claim ID is stored in the Cardano title record.
4. The same bank key signs on both chains.

The shipment fingerprint is built from the carrier, bill number, voyage and containers, together with a secret shared only by member banks. Outsiders therefore cannot test whether a shipment is financed.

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
| ABS Trade Finance Registry (Singapore) | Warns banks about possible duplicate financing | Blocks the second deal on-chain, and keeps each bank's data private |

## Tech stack

| Part | Technology |
| --- | --- |
| Cardano smart contracts | Aiken |
| Cardano transactions | Mesh SDK and Blockfrost, on the Preprod test network |
| Importer wallet | Lace or Eternl (CIP-30) |
| Midnight smart contract | Compact, Midnight.js and a local proof server |
| Web app and API | Next.js and TypeScript |
| AI document check | A large language model for reading documents; rules in TypeScript |

Everything runs on test networks. The deposit token (tUSD-D) is a test token with no value.

## Project status

| Part | Status |
| --- | --- |
| Design and architecture | Done |
| Cardano contracts | Planned |
| Midnight financing registry | Planned |
| Web app and API | Planned |
| AI document check | Planned |
| Demo video | Planned |

## Try it

The demo video, a live link and setup steps will be added here before submission on 14 December 2026.
