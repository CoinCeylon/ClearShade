# ClearShade technical design

**Status:** final design for the build phase, 9 December 2026. Changes after this point need a short note in [Decision log](#16-decision-log).

This document is the single source of truth for how ClearShade is built. The [README](../README.md) explains the product; this document explains the system: every component, every on-chain rule, every cross-chain step, the APIs, the screens, the threat model and what "production quality" means here. The day-by-day schedule is in [BUILD-PLAN.md](BUILD-PLAN.md).

## Contents

1. [Key decisions at a glance](#1-key-decisions-at-a-glance)
2. [Goals, scope and quality bar](#2-goals-scope-and-quality-bar)
3. [Actors and trust model](#3-actors-and-trust-model)
4. [System architecture](#4-system-architecture)
5. [Cardano on-chain design](#5-cardano-on-chain-design)
6. [Midnight on-chain design](#6-midnight-on-chain-design)
7. [Cross-chain protocol](#7-cross-chain-protocol)
8. [Platform API and services](#8-platform-api-and-services)
9. [Bank node](#9-bank-node)
10. [AI document check](#10-ai-document-check)
11. [User interfaces](#11-user-interfaces)
12. [Security and threat model](#12-security-and-threat-model)
13. [Production readiness](#13-production-readiness)
14. [Business model and adoption](#14-business-model-and-adoption)
15. [Repository layout and tech stack](#15-repository-layout-and-tech-stack)
16. [Decision log](#16-decision-log)
17. [Open items to verify](#17-open-items-to-verify)

---

## 1. Key decisions at a glance

| Area | Decision | Why |
| --- | --- | --- |
| Cardano contracts | **Three Aiken multi-validators**: `registry` (mint + spend), `title` (mint + spend), `deposit` (mint) | A multi-validator's policy ID equals its script hash, which removes the circular dependency between a title policy and the contract that holds the title |
| Settlement | Listing and settlement are **states of the title UTxO**, not a separate escrow contract | One validator enforces the pledge through every state; no cross-contract trust; simpler double-satisfaction defence |
| Membership | **On-chain registry UTxO identified by a one-shot auth NFT**, read as a reference input. It lists carriers (with their carrier codes), banks and admins, and is updated by a consortium multisig | Members can join or leave without redeploying contracts; a fake registry cannot carry the NFT |
| Title identity | One policy for all titles; **asset name = blake2b-256 of the consumed seed UTxO reference**; titles live at the title script's enterprise address | Unique per mint, one policy ID to index, no per-title script, no staking-part tricks |
| Shipment anchor | The carrier writes a salted **commitment to the normalised bill number** into the title datum | Banks check the bill number against the chain before computing the Midnight key, so neither the platform nor the exporter can feed them a different one |
| Pledge privacy | Pledges go to a **one-time key per loan**, derived by the bank node; Cardano stores only a **claim commitment** | Cardano shows *that* a title is pledged, never *to whom* |
| Pledge enforcement | Each pledge records `enforceable_after`. After that time **the lender alone can take the title** (`Enforce`), and the lender can cancel a stale listing at any time | A pledge the lender cannot enforce on default is not security |
| Settlement privacy | Mode B (atomic swap) amounts are public by design. Mode A stores only a **salted hash of the sale terms**, and **the exporter must sign** every Mode A release | Banks that need private amounts use Mode A, and nobody can release the title without the exporter |
| Fees | A **platform fee sponsor** pays Cardano fees and collateral; bank nodes pay Midnight fees with **DUST** | No user holds ADA or NIGHT; a bank's own wallet never appears in a pledge transaction |
| Midnight contract | One Compact contract: `financing_registry` with a **member Merkle tree**, a **claims map** keyed by a peppered shipment key, ownership by secret, **block-time expiry with a one-year lifetime cap**, and an **audit commitment** the consortium auditor can test | Proves "an approved bank registered this" without saying which; a claim cannot block a shipment for ever; abuse can be traced |
| Financing check | **Bank-first.** Every loan is checked and registered on Midnight when the bank books it, called from the bank's own loan system, **whatever the collateral**. Pledging the title on Cardano is an option the bank chooses per loan ([§7.4](#74-claim-only-loans)) | Banks keep their own document examination and collateral process, so ClearShade plugs into how they already lend. Midnight then records loans that Cardano never sees, instead of mirroring every pledge |
| Cross-chain link | **Saga run by the lending bank's node**: Midnight claim first, then, for a loan secured by the title, a Cardano pledge **valid for 10 minutes**; compensation only after the chain shows the pledge did not happen; claims **renewed automatically** while the title is pledged | No trustless bridge exists; the bank is the party with the incentive and the keys; a pledge must never outlive its claim |
| Bank data | Loan amounts, terms and clients live **only in each bank node's own database**, and **each bank node serves its own console** | The platform never holds loan data, and never serves the code that reads it |
| Off-chain stack | TypeScript everywhere: Fastify API, Next.js web app, Mesh SDK, Midnight.js, PostgreSQL, pg-boss jobs | One language, shared types, matches the workshop toolkit |
| AI | Claude Opus 5.5 via the Anthropic TypeScript SDK with **structured outputs**; every extracted value must be **grounded** in the document text; **deterministic rules decide**; report signed and hashed | Repeatable, auditable, resistant to prompt injection |
| Users and crypto | Exporters and carriers: **custodial keys** (demo custody, envelope-encrypted) that sign **only transactions matching an action the user approved**. Importer: **CIP-30 wallet** (Lace, Eternl). Banks: own nodes | Real users never handle seed phrases; the importer path shows a real wallet |
| Networks | Cardano **Preprod**; Midnight **Preview**, with a local Midnight network (`undeployed`, in Docker) for development and CI | Test networks only, as the rules require. Midnight Preview needs no third-party account and has a generous faucet; Midnight Preprod now runs only through Blockfrost, and a new wallet's first sync there can take hours |
| Toolchain | **Versions pinned to a set checked on 9 Dec 2026** ([§15.1](#151-pinned-versions)): Aiken 1.1.24, Mesh 1.9.2, Compact 0.37.0, Midnight.js 6.0.0, proof server 9.0.2 | Midnight.js 6 and Mesh 2 both shipped breaking changes in the week before the build; pinning avoids half-migrated tutorials |

---

## 2. Goals, scope and quality bar

### 2.1 Goals

1. A shipment's bill of lading becomes one on-chain title that only an approved carrier can issue.
2. A title pledged as collateral cannot move, be sold or be surrendered without the lender, and the lender can enforce it if the loan is not repaid.
3. Once a member bank has financed a shipment, no other member bank can register a claim on it, whatever instrument the shipment is presented under and whatever collateral the first bank took (its own documents or a pledged title), and no bank learns who financed it. This binds banks that follow the consortium rule "register before you lend"; Midnight cannot stop a bank that lends without checking.
4. Payment and title change hands together (atomic swap), or through a bank-confirmed release that matches how documents-against-payment works today.
5. Documents are checked by AI with deterministic, auditable rules.
6. Banks and carriers integrate through an API; ordinary users never handle crypto. A bank can start with the financing check alone, called from its own loan booking, without changing how it examines documents or takes collateral.

### 2.2 What "production quality" means for this build

This is a hackathon build, but it is engineered like a product. Every item below is in scope:

| Practice | Applied as |
| --- | --- |
| Correct on-chain rules | Every validator rule has a positive and a negative test; each loophole from the review has a named test that proves it is closed |
| Typed boundaries | Shared zod schemas for every API body; Plutus data codecs tested against Aiken-generated CBOR (golden tests) |
| Security | Threat model ([§12](#12-security-and-threat-model)), least-privilege keys, encrypted custody, hashed API keys, RBAC, rate limits, input validation, no secrets in git |
| Reliability | Idempotency keys on every write, transaction state machine with confirmations, saga compensation, retries with backoff, graceful shutdown |
| Observability | Structured JSON logs with request IDs and redaction, health and readiness endpoints, an audit log of every privileged action |
| Operability | One-command local setup, `.env.example`, database migrations, seed and deploy scripts, Docker Compose for all services |
| Quality gates | CI on every push: Aiken tests, Compact tests, typecheck, lint, unit tests, API contract tests |
| Documentation | README, this design, API reference (OpenAPI), setup guide, security notes, adoption brief, demo video |

### 2.3 Scope

**In scope for 14 December:** everything in sections 5 to 11, on Cardano Preprod and Midnight Preview, with simulated bank and carrier back-office systems calling the API.

**The bank's job, not ClearShade's:** examining documents, detecting forged or altered documents, credit decisions, and taking collateral other than a pledged title. In particular, before a claim-only loan the bank confirms through its own process that the bill of lading is genuine; if a title exists, its node checks the bill number against it. ClearShade detects double financing across banks; it does not replace document examination.

**Out of scope (production roadmap):** more than one legitimate financing of the same shipment (pre- and post-shipment finance, syndicated loans, a letter of credit plus discounting), which the one-claim-per-shipment rule refuses today; real money and real tokenised deposits, hardware security modules, a governed pepper-rotation ceremony, DCSA PINT interoperability with other eBL platforms, customs (ASYCUDA) integration, mobile apps.

---

## 3. Actors and trust model

### 3.1 Actors

| Actor | Represents | Keys | Interface |
| --- | --- | --- | --- |
| Carrier | Shipping line or NVOCC issuing the bill of lading | Carrier member key (custodial in demo) | Carrier portal, API |
| Exporter | Seller and first holder | Holder key (custodial) | Exporter portal |
| Lending bank | Bank financing the exporter (Bank A) | Bank node: Midnight wallet, member secret, one-time pledge keys | Bank console (served by its own node); its own loan system through the node's loan-booking API |
| Other bank | Bank asked to finance the same shipment (Bank B) | Bank node | Bank console |
| Importer | Buyer and next holder | CIP-30 wallet key | Importer portal + Lace or Eternl |
| Importer's bank | Pays for the importer; issues tUSD-D | Bank node: Cardano member key | Bank console |
| Consortium | Governs membership; its auditor can identify the bank behind a claim, under consortium rules | Registry admin multisig (2 of 3 in demo); Midnight admin secret; every member's audit tag | Scripts (the admin portal is a stretch goal) |
| Public | Anyone verifying a title | None | Verify page |

### 3.2 What each party has to trust

| Party | Trusts | Does not need to trust |
| --- | --- | --- |
| Lending bank | Cardano and Midnight consensus; its own node | The platform operator, other banks, the exporter |
| Other banks | That members follow the consortium rule "register before you lend", and that a bank lending without a title confirmed the bill of lading is genuine | The lending bank's identity, terms or collateral method (never revealed) |
| Exporter, carrier (demo) | The platform's custody service | — (production: own keys or a regulated custodian) |
| Importer | Cardano consensus; its own wallet | The platform: the atomic swap cannot pay without delivering the title |
| Public verifier | Cardano consensus | The platform database: the verify page reads the chain directly |

The platform operator is trusted only for liveness and for custodial users in the demo. It can never move a pledged title, read loan terms or forge a financing claim. It does learn which bank an exporter asked for finance, because it relays the request and holds the exporter's key; the public and the other banks do not. In production, exporters hold their own keys and send requests to banks directly.

---

## 4. System architecture

### 4.1 Components

| Component | Runs as | Responsibility |
| --- | --- | --- |
| `apps/web` | Next.js app | Carrier, exporter and importer portals, the admin screens and the public verify page |
| `apps/bank-console` | Static React app (Vite), built once | The bank officer's screens. Each bank node serves it from its own origin, and it talks only to that node |
| `apps/api` | Fastify service | Platform API: titles, documents, listings, transaction assembly, custody, fee sponsor, event feed, auth |
| `apps/worker` | Node process (pg-boss) | AI checks, chain indexer, transaction confirmation tracking |
| `apps/bank-node` | One process per bank (three in the demo: same image, different configuration) | The bank's own API, database and console; Midnight wallet and contract calls; one-time key derivation; signing policy; saga; reconciliation |
| `proof-server` | Docker image `midnightntwrk/proof-server:9.0.2`, bound to 127.0.0.1 | Generates zero-knowledge proofs; witnesses never leave the machine. One is shared by the three demo bank nodes; in production each bank runs its own |
| `postgres` | Docker | Platform database (one schema) and bank node databases (one database per bank) |
| `object-store` | Local encrypted volume (S3-compatible interface) | Uploaded trade documents, encrypted at rest |
| `simulators` | Scripts | Carrier and bank back-office systems calling the API with API keys |
| Cardano Preprod | External, via Koios (no account needed; Blockfrost closes Preprod on 30 Dec 2026) | Titles, registry, settlement, tUSD-D |
| Midnight Preview | External, via the public node RPC and the indexer's GraphQL API (v4) | Financing registry |

### 4.2 Deployment view

```text
                         ┌──────────────────────────── platform (operator) ───────────────────────────┐
 Browser ── HTTPS ─────▶ │  web (Next.js) ──▶ api (Fastify) ──▶ postgres (platform)                   │
   ├ Lace / Eternl       │                       │  ├─ custody (exporter, carrier keys, envelope-enc)  │
   │  (CIP-30, importer) │                       │  ├─ fee sponsor wallet                              │
   │                     │                       │  └─ object store (encrypted documents)              │
   │                     │  worker ──────────────┤  (AI check, indexer, confirmations)                 │
   │                     └───────────────────────┼─────────────────────────────────────────────────────┘
   │                                             │ Koios (Preprod)               │ Anthropic API
   │                                             ▼                                ▼
   │                                       Cardano Preprod                    Claude Opus 5.5
   │
   └── bank console ──▶ ┌────── bank node (one per bank, bank-hosted) ──────┐
                        │ console, API, auth ─ bank DB (loans, terms)        │──▶ platform api (title data,
                        │ signing policy ─ one-time key HD wallet            │    tx assembly, events)
                        │ Midnight.js ─ proof server (local)                 │──▶ Midnight Preview
                        └────────────────────────────────────────────────────┘     (node RPC, indexer)
```

The bank console is a separate static app that **each bank node serves from its own origin** (in the demo, `http://bank-a.localhost:4101`, `http://bank-b.localhost:4102` and `http://bank-c.localhost:4103`; a host name each, because cookies are not kept apart by port). Its code and its data calls never pass through the platform, so neither platform-served JavaScript nor the platform API can read loan data.

### 4.3 Data ownership

| Data | Stored in | Visible to |
| --- | --- | --- |
| Title state (holder, status, pledge lock) | Cardano (source of truth); platform DB (index) | Public |
| Trade documents | Platform object store, encrypted | Parties to the trade |
| AI reports | Platform DB; hash on Cardano at pledge | Parties to the trade, the bank the exporter shares them with |
| Financing claim existence | Midnight public ledger | Member banks (only they can compute the key) |
| Loan amount, client, terms, collateral method, one-time key path, claim secret | Bank node DB | That bank only |
| Which bank an exporter asked for finance | Platform DB (`financing_requests`) | The platform operator and that bank |
| Custodial keys | Platform DB, envelope-encrypted | Custody module only |
| Audit log | Platform DB and bank node DB (append-only tables) | Operators, auditors |

---

## 5. Cardano on-chain design

All validators are written in Aiken (compiler 1.1.24, stdlib 4.0.0), target Plutus V3, and use inline datums only.

### 5.1 Validators and deployment order

```text
1. registry   (parameter: seed UTxO)              → mints the registry auth NFT once, guards the registry UTxO
2. deposit    (parameter: registry policy ID)     → mints and burns tUSD-D, member banks only
3. title      (parameters: registry policy ID,    → mints titles, guards every title UTxO
               tUSD-D policy ID)
```

The tUSD-D asset name is the constant `tUSD-D`. Each validator is deployed once as a **reference script** in an output locked at an always-fail address, so every later transaction references it instead of carrying the script. The deploy script records all hashes, addresses and reference UTxOs in `deployments/preprod.json`, which the services read at start-up.

**Validator freeze.** Any change to `title` changes its policy ID, which strands every demo title and breaks the explorer links in the README. Validators are therefore frozen at the Thursday go/no-go gate ([BUILD-PLAN.md](BUILD-PLAN.md)). A later fix means redeploying and re-running the demo from scratch.

### 5.2 `registry` validator

**Purpose:** one UTxO holds the list of approved carriers and banks. It is identified by an NFT that can only ever be minted once.

```aiken
type RegistryDatum {
  version: Int,
  carriers: Pairs<VerificationKeyHash, ByteArray>,  -- carrier key → carrier code (SCAC), used in the Midnight shipment key
  banks: List<VerificationKeyHash>,
  admins: List<VerificationKeyHash>,
  threshold: Int,                                   -- admin signatures needed to update
}

type RegistryMint { Bootstrap }     -- mint redeemer
type RegistryAction { Update }      -- spend redeemer
```

| Handler | Rule |
| --- | --- |
| mint `Bootstrap` | The seed UTxO is spent; exactly one token with asset name `"registry"` is minted; it goes to the registry's own address with a valid datum (`threshold ≥ 1`, `threshold ≤ length(admins)`, no duplicate keys or carrier codes) |
| spend `Update` | At least `threshold` of the current admins sign; exactly one continuing output at the same address holding the auth NFT and only ADA; the new datum is valid; the auth NFT is never burned |

Other validators find the registry by looking for the **auth NFT in a reference input**. A copy of the registry without the NFT is ignored.

### 5.3 `deposit` validator (tUSD-D)

**Purpose:** a test token that stands in for a tokenised bank deposit in Mode B settlement.

| Handler | Rule |
| --- | --- |
| mint, positive quantity | The registry is a reference input; at least one signer is a bank in the registry; only asset name `tUSD-D` is minted |
| mint, negative quantity (burn) | Allowed: whoever holds tokens may burn them (redemption) |

A lender burns the tUSD-D it receives at a one-time address **in place**, in a sponsored transaction, so repayments are never swept to a known treasury address ([§5.5](#55-what-cardano-reveals)). If time runs short, the fallback is a native-script policy signed by Bank C ([BUILD-PLAN.md](BUILD-PLAN.md) cut list).

### 5.4 `title` validator

**Purpose:** issue titles and enforce every rule on them for their whole life.

#### Token

- Policy ID = the `title` script hash.
- Asset name = `blake2b_256(cbor(seed))`, where `seed` is a UTxO reference spent in the minting transaction. A UTxO can be spent only once, so every title name is unique.
- Quantity is always 1. There is no CIP-25 or CIP-68 metadata containing trade data, because metadata is public.
- Every title lives at the title script's **enterprise address** (payment credential = the script, no staking part).

#### Datum

```aiken
type TitleDatum {
  version: Int,                         -- 1
  carrier: VerificationKeyHash,         -- issuing carrier, a registry member at mint time
  bl_commitment: ByteArray,             -- blake2b_256("clearshade:bl" || bl_salt || normalise(bl_number)); anchors the Midnight key
  doc_commitment: ByteArray,            -- blake2b_256(doc_salt || sha256(bill of lading PDF))
  holder: VerificationKeyHash,          -- current holder (exporter, then importer)
  status: TitleStatus,
}

type TitleStatus {
  Active
  Pledged { pledge: Pledge }
  Listed { pledge: Option<Pledge>, terms: SaleTerms }
}

type Pledge {
  lender: VerificationKeyHash,          -- one-time key for this loan, not the bank's known key
  claim_commitment: ByteArray,          -- links to the Midnight claim; only the lender can open it
  report_hash: ByteArray,               -- hash of the AI report the lender relied on
  enforceable_after: Int,               -- POSIX ms, rounded up to a whole week (one hour in demo mode); the lender may enforce after this
}

type SaleTerms {
  buyer: VerificationKeyHash,
  expires_at: Int,                      -- POSIX ms
  settlement: Settlement,
}

type Settlement {
  AtomicSwap { price: Int, lender_amount: Int }       -- tUSD-D base units; public by design
  BankConfirmed { buyer_bank: VerificationKeyHash, terms_hash: ByteArray }
}
```

The two salts are different on purpose. The document salt travels in the QR code on the bill so that anyone holding the PDF can verify it. The bill-number salt is shared only with banks the exporter approaches, so the public cannot test bill numbers against `bl_commitment`.

In Mode A, `terms_hash = blake2b_256(terms_salt || canonical_json(terms))`, where `terms_salt` is 32 random bytes and `terms` is exactly this object (`ModeATerms` in `packages/shared`), serialised with RFC 8785 canonical JSON (keys sorted, no whitespace):

```json
{ "currency": "USD", "lender_amount": 3000000, "price": 4850000, "remittance_account": "DEMO-EXPORTER-ACC-001" }
```

`price` and `lender_amount` are integers in the currency's minor units with `0 <= lender_amount <= price`; `currency` is an ISO 4217 code; `remittance_account` is 1 to 64 characters. No other keys are allowed. The lender's node, the importer's bank node and the exporter portal all hash this same object. The exporter, the lender and the importer's bank hold the preimage, so any of them can prove the agreed terms later, while the chain shows no amounts.

The other commitments use the same byte rules (`‖` is concatenation, strings are UTF-8, every salt, nonce and key is exactly 32 bytes): `bl_commitment = blake2b_256("clearshade:bl" ‖ bl_salt ‖ normalise(bl_number))` and `doc_commitment = blake2b_256(doc_salt ‖ sha256(pdf))`.

#### State machine

```text
                             mint: Issue
                                  │
                                  ▼
                               Active ───────── Pledge ─────────────▶ Pledged
                              │      ▲ ◀──── ReleasePledge, Enforce ───  │      ▲
                         List │      │ CancelListing               List  │      │ CancelListing
                              ▼      │                                   ▼      │ (same pledge)
                       Listed, no pledge                         Listed, with pledge
                              │                                          │
                              └─────────── Buy or ConfirmRelease ────────┘
                                                    │
                                                    ▼
                                         Active, holder = buyer
                                                    │
                                     Surrender: token burned (holder and carrier sign)

   Transfer keeps a title Active with a new holder. Enforce moves a pledged title to a holder the lender chooses.
```

#### Spend redeemers

| Redeemer | From | To | Must sign | Other checks |
| --- | --- | --- | --- | --- |
| `Transfer { new_holder }` | Active | Active, `holder = new_holder` | holder | `new_holder ≠ holder` |
| `Pledge { pledge }` | Active | Pledged with exactly this pledge | holder **and** `pledge.lender` | `lender ≠ holder`; commitment and hash are 32 bytes |
| `ReleasePledge` | Pledged | Active | `pledge.lender` | — |
| `Enforce { new_holder }` | Pledged | Active, `holder = new_holder` | `pledge.lender` only | The validity range has a finite lower bound at or after `enforceable_after` |
| `List { terms }` | Active or Pledged | Listed, pledge carried over unchanged | holder, **and** `pledge.lender` if pledged | `buyer ≠ holder`; the validity range has a finite upper bound before `expires_at`. AtomicSwap: `price > 0`, `0 ≤ lender_amount ≤ price`, `lender_amount = 0` when not pledged. BankConfirmed: `terms_hash` is 32 bytes and `buyer_bank` is a registry bank |
| `CancelListing` | Listed | Active if no pledge; Pledged with the **same** pledge otherwise | holder, **or** `pledge.lender`, **or** anyone once the validity range starts after `expires_at` | Holder and every other field unchanged |
| `Buy` (Mode B) | Listed with AtomicSwap | Active, `holder = buyer` | `buyer` | The validity range has a finite upper bound before `expires_at`. If `lender_amount > 0`, an output to the lender's key holds at least `lender_amount` tUSD-D. If `price − lender_amount > 0`, an output to the holder's key holds at least that much. Each payment output carries an inline datum equal to the spent title's output reference |
| `ConfirmRelease { payment_ref }` (Mode A) | Listed with BankConfirmed | Active, `holder = buyer` | `buyer_bank`, **the holder**, **and** `pledge.lender` if pledged | The validity range has a finite upper bound before `expires_at`; `buyer_bank` is still a registry bank; `payment_ref` is 32 bytes (hash of the bank payment reference, kept as the audit trail) |
| `Surrender` | Active | Token burned | holder **and** `datum.carrier` | The mint field burns exactly this token |

#### Mint redeemers

| Redeemer | Rule |
| --- | --- |
| `Issue { seed }` | `seed` is spent; exactly one token named `blake2b_256(cbor(seed))` is minted and nothing else under this policy; the signer is a carrier in the registry (reference input with the auth NFT); exactly one output holds the token, at the title script's **enterprise address**, with only ADA besides it and an inline datum with `version = 1`, `status = Active`, `carrier = signer`, and 32-byte `bl_commitment` and `doc_commitment` |
| `Retire` | Every quantity under this policy is −1; the matching title input is spent with `Surrender` (enforced by the spend handler) |

#### Invariants checked on every spend except `Surrender`

These close the bypasses found in the design reviews.

1. **One title per transaction.** Exactly one input has the title script as its payment credential, whatever its staking part, and that input holds exactly one token under the title policy. This rules out one payment settling two listings (double satisfaction) and makes forged UTxOs at the script address unspendable.
2. **Same place, same token.** Exactly one output goes to the title script, at **exactly the input's address**, holding the same title token and only ADA. Nobody can redirect the title or attach junk tokens that make it unspendable.
3. **ADA cannot be drained.** The continuing output keeps at least the input's ADA.
4. **Only permitted fields change.** `version`, `carrier`, `bl_commitment` and `doc_commitment` never change. `holder` and `status` change only as the redeemer table allows. A transfer can therefore never clear a pledge.
5. **No stray minting.** The transaction mints nothing under the title policy.
6. **Inline datum required** on the continuing output.

#### Mint-time invariant

A new title can only be minted **straight into the title contract**, at its enterprise address. A carrier cannot mint into an ordinary wallet, where no lock would apply.

### 5.5 What Cardano reveals

| Field | Visible to everyone | Why it is acceptable |
| --- | --- | --- |
| Carrier key and carrier code | Yes | Carriers are known, accountable members |
| Holder key | Yes (pseudonymous) | Needed to check ownership; linkable to a company only through the platform |
| Status, pledged or not | Yes | Buyers and banks must see it |
| Lender | One-time key only | Unlinkable to the bank without the bank's records |
| When a pledge becomes enforceable | Yes, rounded up to a whole week (one hour in demo mode, so Enforce can be shown live) | Shows the rough loan tenor, not the lender or the amount |
| Claim commitment, report hash, bill-number and document commitments | Hashes only | Salted or nonce-based, so they cannot be brute-forced |
| Mode B price and lender amount | Yes | Stated in the README; banks that need private amounts use Mode A |
| Mode A price and lender amount | No: only a salted `terms_hash` | The parties hold the terms and can prove them later |
| Mode A importer's bank | Yes: its registry key signs the release | It is the buyer's payment bank, not the lender |
| Mode A payment reference | Hash only | The bank keeps the preimage |

**Fee payer privacy.** If a bank's own wallet paid the fee for a pledge, the transaction would reveal the bank. The platform fee sponsor therefore pays fees and provides collateral for every transaction except `Buy`, where the importer's wallet pays.

**Repayment privacy.** tUSD-D paid to a lender's one-time address is burned there in a sponsored transaction, never swept to a known treasury address.

**What the operator sees.** The platform relays financing requests and, in the demo, holds the exporter's key, so it knows which bank an exporter approached. The public and the other banks do not.

### 5.6 Off-chain transaction building

| Concern | Approach |
| --- | --- |
| Library | Mesh SDK 1.9.2 (`MeshTxBuilder`), the API taught in the Cardano workshop; its Koios provider for reads, evaluation and submission |
| Script data | `plutus.json` blueprint from `aiken build`; parameters applied with Mesh's blueprint helpers; hashes checked against `deployments/preprod.json` at start-up |
| Datum codecs | Hand-written TypeScript codecs in `packages/cardano`, with **golden tests**: Aiken tests print the CBOR of fixed datums, and the TypeScript tests must produce identical bytes |
| Multi-party signing | The API builds the unsigned transaction; the bank node checks it and adds its witness; custody adds holder or carrier witnesses only for an approved intent ([§8.4](#84-custody-demo)); the fee sponsor signs last; the worker submits. Each step uses partial signing |
| Validity windows | Every transaction has a finite validity range. A Pledge transaction is valid for **10 minutes** from when it is built, so a signed pledge cannot land after the bank has given up on it ([§7.1](#71-financing-saga-run-by-the-lending-banks-node)) |
| Script cost | Every builder evaluates execution units before signing and fails early with a clear error |
| Indexing | Titles are found by the title policy token, never by address alone, because anyone can create a UTxO with a forged datum at a script address |
| Confirmation | A transaction is `submitted`, then `confirmed` after 3 blocks on Preprod (configurable); a rollback re-syncs the affected titles |
| Demo of a refused transfer | Builders normally stop a failing transaction during evaluation. For the demo, the transfer of a pledged title is submitted with a fixed execution budget and no local evaluation, so **the Cardano node itself rejects it**, and the UI shows the node's error |

### 5.7 Validator test plan

| Test group | Examples |
| --- | --- |
| Happy paths | Each redeemer from each allowed state |
| Signatures | Each redeemer without each required signer fails |
| Loophole tests (named) | `mint_into_wallet_fails`, `mint_to_staked_address_fails`, `transfer_cannot_clear_pledge`, `cancel_restores_pledge`, `fake_registry_ignored`, `one_payment_two_titles_fails`, `two_titles_different_stake_parts_fails`, `spend_forged_utxo_fails`, `junk_token_in_output_fails`, `redirect_to_other_address_fails`, `surrender_while_pledged_fails`, `buy_after_expiry_fails`, `buy_without_upper_bound_fails`, `underpay_lender_fails`, `buy_unpledged_pays_holder_only`, `buy_lender_amount_equals_price`, `confirm_release_without_holder_fails`, `enforce_before_maturity_fails`, `enforce_by_holder_fails`, `lender_cancels_listing`, `stranger_cancels_before_expiry_fails`, `anyone_cancels_after_expiry` |
| Property tests (stretch) | With `aiken-lang/fuzz` 3.0.0: random datums and redeemers; the immutable fields never change on any accepted spend |
| Golden tests | Datum and redeemer CBOR matches the TypeScript codecs byte for byte |

---

## 6. Midnight on-chain design

One Compact contract, `financing_registry`, written in Compact language 0.29 (toolchain 0.37.0) and deployed to Midnight Preview. Its membership proof follows the official `voting` example in [`midnightntwrk/midnight-examples`](https://github.com/midnightntwrk/midnight-examples), and the `zk-loan` example there is the reference for the bank-side flow.

Each bank node calls the contract through Midnight.js 6 with proofs generated by a proof server on its own machine. Each bank node runs a headless wallet (wallet SDK) holding tNIGHT from the faucet, registered for DUST generation. It pays fees in DUST, so no user ever touches Midnight tokens.

### 6.1 The shipment key

The key that identifies a shipment on Midnight is computed in the bank node, never in the circuit:

```text
key = HMAC-SHA-256(pepper, "clearshade:shipment:v1" || carrier_code || 0x00 || normalise(bl_number))
```

| Part | Rule |
| --- | --- |
| `pepper` | 32-byte secret shared only by member banks; distributed off-chain by the consortium |
| `carrier_code` | The code recorded for the carrier in the Cardano registry (SCAC or the registry's own code), upper case. For a carrier outside the registry, its official SCAC, normalised by `normaliseCarrierCode` |
| `normalise(bl_number)` | See the exact rule below |
| Where the inputs come from | The carrier code from the registry. The bill number from the financing request or the bank's own loan file. If a title exists, the bill number is **checked against the title's `bl_commitment` on Cardano** before use; if not, the bank's own document examination stands behind it ([§2.3](#23-scope)) |

**Bill-number normalisation** (`normaliseBlNumber` in `packages/shared`, frozen by `test-vectors/v1.json`), in this order:

1. Unicode NFKC, then upper case.
2. Remove all whitespace, `-`, Unicode dashes (U+2010 to U+2015, U+2212), `.` and `/`.
3. Replace the letter `O` with `0`, and `I` or `L` with `1`.
4. Reject the bill number if any character is not `A-Z` or `0-9` (this rejects look-alike letters such as Cyrillic `О`) or the result is empty.
5. The numeric part is the trailing run of digits. Strip its leading zeros, keeping a single `0` if it is all zeros.

So `DEMO 000123`, `dem-123` and `DEM.0123` all become `DEM123`. The rule deliberately merges look-alike variants: a wrong merge can only cause a refused second loan and a manual check, never a missed double financing. The function is idempotent and is applied inside `shipmentKey` and `blCommitment`, so callers cannot skip it. The carrier code is upper-cased and must match `^[A-Z0-9]{2,10}$`.

Using only the carrier and bill number keeps the key stable. Every extra field (voyage, containers) is one more place where a fraudster could change a character to get a "new" shipment. The circuit receives only the 32-byte key, so the pepper never enters a proof.

Because the key contains only the carrier and bill number, a bank can compute it for **any** presentation of the shipment: the title, a paper copy, an invoice-finance request naming the bill, or another platform's eBL. That is what Midnight adds beyond Cardano's public "pledged" status, and it is why every loan is registered, not only loans secured by a pledge ([§7.4](#74-claim-only-loans)).

**Presentations without the title.** When a bank is asked to finance against an invoice or a paper copy, it first looks the bill up with the member-only B/L lookup (`GET /v1/bl-lookup`). If a title exists, the bank computes the key and checks the registry. If none exists, the bill is confirmed through the bank's own process (for example with the carrier), as paper bills are today, and the key is computed from the confirmed bill number. A changed digit therefore cannot pass as an unknown new shipment.

**Known limit.** A house bill from a freight forwarder and a master bill from the ocean carrier for the same cargo give two keys. Extra keys per container number (ISO 6346, which has a check digit) would close this; it is on the roadmap.

### 6.2 Public ledger state

```text
export sealed ledger admin_commitment : Bytes<32>       -- persistentHash([pad(32, "clearshade:admin"), admin_secret])
export sealed ledger max_claim_life   : Uint<64>        -- longest a claim may live after registration (365 days, in block-time units)
export ledger members : MerkleTree<10, Bytes<32>>       -- leaf = persistentHash([pad(32, "clearshade:member"), audit_tag]); up to 1,024 members
export ledger claims  : Map<Bytes<32>, Claim>           -- keyed by the shipment key

-- audit_tag = persistentHash([pad(32, "clearshade:audit"), member_secret])
--             derived in the circuit; given to the consortium auditor at onboarding, never published

struct Claim {
  owner_commitment : Bytes<32>   -- persistentHash([pad(32, "clearshade:owner"), claim_secret]); proves ownership later
  audit_commitment : Bytes<32>   -- persistentHash([pad(32, "clearshade:claim-audit"), audit_tag, key])
  registered_at    : Uint<64>    -- block time at registration, checked in the circuit to within one hour
  expires_at       : Uint<64>    -- rounded up to a whole week; never later than registered_at + max_claim_life
}
```

Sealed fields are set once in the constructor and can never change. The member set is a plain `MerkleTree`, as in the `voting` example. To remove a member, the admin overwrites its leaf with zero (`insertIndex`). Old roots are not accepted, so a removal takes effect at once. A proof built just before a membership change fails, and the bank node fetches a fresh path and retries.

Leaves are public, but they are hashes of audit tags, and audit tags are hashes of member secrets. Other banks therefore cannot compute anyone's audit commitment.

### 6.3 Private state and witnesses (per bank, in the bank node)

| Witness | Provides |
| --- | --- |
| `memberSecret()` | The bank's 32-byte member secret. The circuit derives the audit tag and the member leaf from it |
| `memberPath(leaf)` | The Merkle path to the bank's leaf, from `findPathForLeaf` on the latest ledger state (the `voting` example's pattern) |
| `claimSecret(key)` | A fresh random secret for each claim, stored in the bank node DB |
| `adminSecret()` | Only in the consortium's admin tooling: the admin secret behind `admin_commitment`, for `addMember` and `removeMember` |

Midnight.js keeps private state in its level-based private-state provider inside the bank node. It is backed up with the bank DB.

### 6.4 Circuits

| Circuit | Who calls | Proves and does |
| --- | --- | --- |
| `registerClaim(key, registered_at, expires_at)` | Lending bank | **Membership:** derives the audit tag and leaf from the member secret; the hidden path leads to that leaf, and `members.checkRoot` accepts its root. **Freshness:** `registered_at` is within one hour of the block time. **Uniqueness:** no claim exists for `key`, or the existing one has expired (`blockTimeGte(expires_at)`). **Limits:** `expires_at` is in the future and no later than `registered_at + max_claim_life`. Stores the claim with `owner_commitment` and `audit_commitment`. Check and insert happen in **one transaction**, so two banks cannot both pass |
| `renewClaim(key, new_expires_at)` | Lending bank | Knows the claim secret; the claim has not expired; the new expiry is later than the current one and no later than `registered_at + max_claim_life` |
| `releaseClaim(key)` | Lending bank | Knows the claim secret; removes the claim |
| `addMember(leaf)` / `removeMember(index)` | Consortium | Knows the admin secret; inserts the leaf, or overwrites the leaf at `index` with zero |

Checking whether a shipment is financed needs **no transaction**: a bank node computes the key and reads `claims` from the Midnight indexer. Only member banks can compute keys, so the public map tells outsiders nothing.

Pepper rotation is not in the build: after a rotation, every existing claim would sit under an old key and look free. The production procedure is in [§13](#13-production-readiness).

### 6.5 Expiry, griefing and audit

- **Expiry.** Every claim has `expires_at`: the loan tenor plus 30 days, rounded up to a whole week so it does not reveal the exact tenor. The circuits compare it with the block time (`blockTimeLt`, `blockTimeGte` from the standard library), so no bank's clock is trusted. An expired claim counts as free.
- **Lifetime cap.** Renewals can extend a claim only up to `max_claim_life` (365 days) after registration. A bank that registers a claim without lending can block a rival's client for at most a year, and the audit below exposes it much sooner.
- **Audit.** Each claim stores an audit commitment that the circuit builds from the registering member's own audit tag. The consortium auditor holds every member's audit tag (given at onboarding and checked against the member's leaf). Given a disputed shipment, it can test each member's tag and identify the bank behind the claim **without that bank's cooperation**, and no bank can commit to a rival's identity. This is a deliberate governance power, used only under consortium rules.
- **The lender's duty.** A live pledge must always have a live claim. Each bank node renews its claims automatically ([§7.3](#73-consistency-checks)) and refuses to release a claim while its one-time key still holds a pledge on Cardano. A pledge's `enforceable_after` must fall before its claim's lifetime cap.

### 6.6 Testing

The Compact compiler generates a TypeScript module for the contract. Unit tests run every circuit in the simulator with Vitest:
- A member registers a claim, and a second member is refused on the same key.
- A non-member's proof fails, and so does a removed member's.
- Only the owner can release a claim.
- An expired claim can be registered again.
- An expiry beyond the lifetime cap is refused, for registration and for renewal.
- A stale `registered_at` is refused.
- The audit commitment matches the auditor's recomputation.
- The admin can add and remove members.

Integration tests run against the local `undeployed` network in Docker. A Preview smoke test then deploys the contract and runs register, check and release end to end.

The compiled output of the deployed version (verifier keys and circuit files) is committed under `contracts/midnight/managed/`, because recompiling can change the verifier keys that bank nodes must match.

---

## 7. Cross-chain protocol

There is no trustless bridge between Cardano and Midnight: the Midnight node's bridge module ships switched off. The lending bank's node therefore runs each cross-chain operation as a **saga**: a sequence of steps with recorded state, retries and compensation. The saga protects two rules: **every open loan has a live claim**, and **a live pledge always has a live claim**. The bank chooses the collateral method per loan: **claim only** (the bank relies on its own collateral process) or **claim and pledge** (the title is also locked on Cardano). Both start the same way; only the second touches Cardano.

### 7.1 Financing saga (run by the lending bank's node)

| Step | Action | On failure |
| --- | --- | --- |
| 1 | Receive the case and record it with an idempotency key: from the bank's own loan system through the node's loan-booking API, or from the platform's event feed when the exporter asked through ClearShade | — |
| 2 | **Verify independently.** If a title exists, read it from Cardano by its policy token, not from the platform DB. Check that its status is Active, its carrier is in the registry, and its holder matches the request. Check the bill number against `bl_commitment`, using the salt the exporter shared. If an AI report was shared, check its signature and hash. Without a title (claim only), the bank's own examination has confirmed the bill of lading before this step | Reject with reason |
| 3 | Compute the shipment key (carrier code from the registry, normalised bill number, pepper); read `claims` from the Midnight indexer | If an active claim exists, refuse ("already financed") |
| 4 | Officer approves the loan and chooses the collateral method, in the bank console or the bank's own loan system (amount, tenor, terms and method stored only in the bank DB). A claim-and-pledge loan needs an Active title | Stop |
| 5 | Generate `claim_secret` and, for a pledge, a nonce and the next one-time key (hardened derivation); persist them **before** submitting anything | Retry |
| 6 | Midnight `registerClaim`; wait for finality | If a claim now exists, refuse; other errors retry with backoff |
| 7 | **Claim and pledge only (steps 7 to 10).** Request the Pledge transaction from the platform with `lender` = the one-time key, `claim_commitment = blake2b_256("clearshade:claim" ‖ key ‖ nonce)`, `report_hash` and `enforceable_after`. The transaction is valid for 10 minutes | — |
| 8 | **Check the unsigned transaction** before signing. It must spend the expected title UTxO, its output datum must be exactly the expected Pledged datum, nothing else may be paid or minted, and its validity must end within 10 minutes | Refuse to sign; compensate (step 10) |
| 9 | Sign with the one-time key. The platform adds the holder witness (custody, against the open financing request) and the fee sponsor's witness, then submits. Wait for 3 confirmations | Retry within the validity window |
| 10 | **Compensation**, only when both are true: the transaction's validity window has passed, and the chain shows the title UTxO still unspent or spent by a different transaction. Then call `releaseClaim(key)` so the shipment is not blocked | Alert the operator |
| 11 | Disburse the loan through the bank's own core system (simulated): for claim only, after step 6 is final; for claim and pledge, after step 9 is confirmed | — |

**Crash safety.** Saga state is persisted after every step. After a restart, the node rebuilds each open saga from its own DB and the two chains before it continues: is the claim on Midnight, and did the pledge land on Cardano? A crash between submitting and recording therefore never leaves a pledge without a claim, or a claim without a decision.

### 7.2 Repayment, release and default

| Path | Steps |
| --- | --- |
| Mode B (atomic swap) | The lender approves listing terms with `lender_amount` = the outstanding loan. The `Buy` transaction pays the lender's one-time address first. The bank node sees the payment, burns the tUSD-D in place (sponsored), marks the loan repaid and calls `releaseClaim` once the title is no longer pledged to its key. |
| Mode A (bank-confirmed) | The lender agrees the sale terms with the exporter, as it does today. Its node computes `terms_hash` and sends the terms straight to the importer's bank node, so the platform receives only the hash. (For an unpledged title the exporter enters the terms in the portal, and the operator sees them.) The exporter lists the title with that `terms_hash`. The importer pays through normal banking. The lender keeps its loan amount and remits the remainder to the exporter. Then the exporter (confirming receipt), the importer's bank (confirming payment) and the lender's one-time key all sign `ConfirmRelease`. The lender then calls `releaseClaim`. |
| Early repayment | The exporter repays off-chain; the lender signs `ReleasePledge`, then calls `releaseClaim`. |
| Claim-only loan | When the bank's loan system reports the loan repaid or written off, the node calls `releaseClaim`. Default is handled by the bank's own collateral process; ClearShade has nothing to enforce. If the title is sold meanwhile, it moves without the lender, because the bank chose not to lock it ([§7.4](#74-claim-only-loans)) |
| Default | If a pledged loan is not repaid by `enforceable_after`, the lender cancels any open listing, signs `Enforce` and moves the title to a key it controls. It realises the goods through its normal process and releases the claim when done. |

### 7.3 Consistency checks

A reconciliation job in each bank node runs every 10 minutes. It compares the bank's open loans, its Midnight claims and the Cardano pledges, and then:
- It **renews** any claim whose loan or pledge would outlast it, well before expiry.
- It alerts on any mismatch: an open loan with no claim, a pledged loan whose pledge is missing after the saga window, a pledge with no claim, or a claim with no open loan.
- It alerts 30 days before a claim reaches its lifetime cap.

### 7.4 Claim-only loans

**What changed.** The first design assumed every financing went through ClearShade end to end: the exporter asked through the platform, and the lending bank always pledged the title. Now each bank keeps its own intake, document examination and fraud checks, and ClearShade comes in at one point, when the bank books the loan: "is this shipment already financed?", then "register my claim". Pledging the title is optional.

| | Before | Now |
| --- | --- | --- |
| Where a case starts | Exporter's financing request on the platform | The bank's own loan system (the platform request still works) |
| Collateral | Always a pledged title | The bank's choice: claim only, or claim and pledge |
| Title needed to lend | Yes | No; if one exists, the bill number is checked against it |
| Who confirms the documents are genuine | ClearShade (title and AI report) | The bank's own process; the title and the AI check are aids |
| What Midnight knows that Cardano does not | Almost nothing: every claim matched a public "Pledged" title | Every loan booked without a pledge |
| A second bank asked on the same shipment | Refused | Refused, whatever the first bank's method |

**Why.**

1. **Midnight gets its own job.** When every loan was a pledge, a second bank could already see "Pledged" on Cardano; the claim only repeated it. With claim-only loans, a second bank can find the title **Active** on Cardano and still be refused by Midnight. That is the case Cardano alone cannot catch, and the one behind real double-financing frauds.
2. **It fits how banks lend.** A bank can adopt the check without accepting a digital title as collateral, changing its documents or onboarding its exporters. This is the first adoption level in [ADOPTION.md](ADOPTION.md), and it matches how Singapore's Trade Finance Registry started: a duplicate check first, authenticity checks later.
3. **It keeps the privacy.** Midnight still reveals only that a shipment is financed. The collateral method is not on any chain.
4. **It costs little.** The Midnight contract does not change, because the shipment key never depended on the title. The bank node gains a path that skips the Cardano steps, a loan-booking API for the bank's own system, and a collateral method on each loan.

**What it depends on.**

- **A genuine bill number.** A forged or altered bill number gives a different key and passes the check. Without a title, the bank's own examination must confirm the bill of lading, as it does today ([§2.3](#23-scope), T7). With a title, the bill number is checked against Cardano.
- **"Register before you lend."** A bank that lends without registering is invisible, as before.
- **The title is not locked.** In a claim-only loan the exporter can still transfer or sell the title. That is the bank's risk decision: the claim stops other member banks lending on the shipment, but only a pledge gives the bank control of the goods. ClearShade does not enforce loan agreements.

---

## 8. Platform API and services

### 8.1 API style

| Aspect | Decision |
| --- | --- |
| Framework | Fastify with `@fastify/swagger`; OpenAPI 3.1 published at `/docs` |
| Versioning | URL prefix `/v1` |
| Validation | zod schemas shared with the web app |
| Errors | RFC 9457 problem details (`application/problem+json`) with stable `type` URIs |
| Idempotency | `Idempotency-Key` header required on every POST that builds, signs or submits a transaction; responses cached for 24 hours |
| Pagination | Cursor-based |
| Auth, people | Email and password (argon2id) with a secure, httpOnly, SameSite session cookie and a CSRF token; demo sign-in buttons only when `DEMO_MODE=true` |
| Auth, systems | Per-organisation API keys (`cs_test_…`), stored as SHA-256 hashes, with scopes and last-used tracking |
| Rate limits | Per key and per IP, stricter on authentication and document upload |
| Events | Cursor-based event feed that bank nodes and simulators poll. An organisation may also register a webhook signed with HMAC-SHA256 and a timestamp; the feed stays the source of truth |

### 8.2 Resources

Resource names follow the style of the DCSA electronic bill of lading API (transport document reference, issuance, endorsement, surrender) so that carriers recognise them. The API is DCSA-inspired, not certified.

| Endpoint | Caller | Purpose |
| --- | --- | --- |
| `POST /v1/titles` | Carrier | Issue a title (B/L data + document); returns the title ID and transaction |
| `GET /v1/titles/{id}` | Parties | Title with on-chain state and history |
| `POST /v1/titles/{id}/transfer` | Holder | Endorse to a new holder |
| `POST /v1/titles/{id}/surrender` | Holder, then carrier | Request surrender; the carrier approves |
| `POST /v1/titles/{id}/documents` | Exporter | Upload trade documents |
| `POST /v1/titles/{id}/checks` | Exporter | Start an AI document check |
| `GET /v1/checks/{id}` | Parties | Report, signature and hash |
| `POST /v1/financing-requests` | Exporter | Ask a bank to finance, sharing the report and the bill-number salt with that bank only |
| `GET /v1/bl-lookup` | Member bank nodes | Does a title exist for this carrier code and bill number? Returns the title ID |
| `POST /v1/titles/{id}/pledge-transactions` | Bank node | Build the Pledge transaction for the node to check and sign |
| `POST /v1/titles/{id}/release-pledge-transactions` | Lending bank node | Build the ReleasePledge transaction (early repayment) |
| `POST /v1/titles/{id}/enforce-transactions` | Lending bank node | Build the Enforce transaction |
| `POST /v1/titles/{id}/listings` | Holder | Propose sale terms; the lender approves if the title is pledged. For a pledged Mode A sale the platform receives only `terms_hash` from the lender's node |
| `POST /v1/listings/{id}/cancel` | Holder, lender's node, or anyone after expiry | Build the CancelListing transaction |
| `POST /v1/listings/{id}/buy-transaction` | Importer | Build the Buy transaction for the importer's wallet to sign |
| `POST /v1/listings/{id}/release-transaction` | Importer's bank node | Build the Mode A ConfirmRelease transaction |
| `POST /v1/transactions/{id}/witnesses` | Signers | Add a witness to a pending transaction |
| `GET /v1/events` | Organisations, bank nodes | Event feed, cursor-based (title issued, pledged, listed, sold, surrendered; check completed; financing request received) |
| `GET /v1/verify/{titleId}` | Public | Convenience only: the verify page reads the chain directly in the browser |

Supporting endpoints the screens and nodes also need:

| Endpoint | Caller | Purpose |
| --- | --- | --- |
| `POST /v1/auth/sign-in`, `POST /v1/auth/sign-out`, `GET /v1/auth/session` | Users | Session sign-in and the current principal with its CSRF token |
| `GET`, `POST /v1/api-keys`, `POST /v1/api-keys/{id}/revoke` | Organisation admin, admin | API keys for the caller's own organisation (§8.3) |
| `GET /v1/titles` | Parties | Titles the caller's organisation can see, with status filters |
| `GET /v1/transactions/{id}` | Signers, parties | Pending transaction status, witnesses collected, tx hash (drives the progress component) |
| `GET /v1/financing-requests/{id}`, `POST /v1/financing-requests/{id}/decline` | Exporter, addressed bank node | Request status; a bank node declines with a reason code only |
| `GET /v1/listings`, `POST /v1/listings/{id}/approve` | Parties, lender's node | Open listings; the lender approves a listing of a pledged title |
| `GET /v1/banks` | Exporter | Member banks the exporter can ask for finance |
| `POST /v1/me/wallet` | Importer | Link a CIP-30 wallet's key hash to the importer's organisation |
| `POST /v1/listings/{id}/confirm-funds` | Importer | Mode A: tell the importer's bank the funds are ready (an intent, not a transaction) |
| `GET /v1/checker-key` | Public | The AI checker's Ed25519 public key, so anyone can verify a report signature |

### 8.3 Role-based access

| Action | Carrier | Exporter | Importer | Bank node | Admin | Public |
| --- | --- | --- | --- | --- | --- | --- |
| Issue, approve surrender | ✓ | | | | | |
| Upload documents, run check, request finance | | ✓ | | | | |
| Read a check report | | ✓ (ran it) | | ✓ (a bank the exporter asked) | | |
| Read a financing request | | ✓ (made it) | | ✓ (the bank it is addressed to) | | |
| Decline a financing request, with a reason code | | | | ✓ (the bank it is addressed to) | | |
| Transfer, list, cancel listing, request surrender | | ✓ (holder) | ✓ (holder) | | | |
| Buy | | | ✓ | | | |
| Build pledge, enforce, cancel or release transactions; B/L lookup | | | | ✓ | | |
| Manage members (carriers, banks, organisations) | | | | | ✓ | |
| Manage own organisation's API keys | ✓ (org admin) | ✓ (org admin) | ✓ (org admin) | | ✓ | |
| Verify a title | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

Every rule is enforced in the API by organisation and role, and checked again on-chain by the validators.

### 8.4 Custody (demo)

| Aspect | Decision |
| --- | --- |
| What it holds | Exporter and carrier signing keys |
| Storage | Each key encrypted with AES-256-GCM using a per-key data key; data keys wrapped by a master key from the environment (a stand-in for a cloud KMS) |
| Intent-bound signing | The custody module signs only a transaction that matches a recorded, approved **intent**: the user's own action in the portal, or, for a Pledge, an open financing request from this exporter, for this title, to the bank whose node requested the transaction. It decodes the transaction and checks inputs, outputs, datum and validity range against the intent before signing |
| Production path | Cloud KMS or HSM, or users' own wallets; this is stated as **demo custody** in the README |

### 8.5 Worker jobs

| Job | Trigger | Notes |
| --- | --- | --- |
| `ai-check` | New check | Retries twice on transient API errors |
| `tx-submit` | Transaction fully witnessed | Submits through Koios after evaluation; idempotent by tx hash |
| `cardano-indexer` | Every 20 s | Finds titles by the title policy token (never by address alone) and the registry by its auth NFT; stores the block hash of each title's latest transaction and re-syncs the title if that block is rolled back |
| `tx-confirmations` | Every 20 s | Moves transactions from submitted to confirmed, expired (validity window passed) or failed |
| `webhook-delivery` | Every 10 s, when a master key is set | Signed payloads, exponential backoff, dead-letter after 10 attempts |

### 8.6 Platform data model (main tables)

`organisations`, `users`, `memberships` (user, organisation, role), `api_keys`, `sessions`, `custody_keys`, `titles` (title ID, carrier, holder, status, last tx, block hash), `title_events`, `documents` (hash, storage key, encryption metadata), `ai_checks` (status, report JSON, report hash, signature, ruleset version, model ID), `financing_requests` (title, bank, status; **no amounts**), `listings` (terms as on-chain), `surrender_requests`, `transactions` (CBOR, purpose, witnesses, status, tx hash), `custody_intents` (what a custody key agreed to sign, bound to the transaction body hash), `events` (the cursor-ordered feed behind `GET /v1/events`), `registry_state` (latest decoded registry datum), `idempotency_keys`, `audit_log`, `webhook_endpoints` (a URL and a sealed secret; the secret is returned once), `webhook_outbox` (one delivery of one event, written in the same transaction).

---

## 9. Bank node

Each bank runs its own node. In the demo, three instances of the same image run with different configuration: Bank A (Colombo, lender), Bank B (Colombo, asked second) and Bank C (Hamburg, the importer's bank).

| Module | Responsibility |
| --- | --- |
| Console host | Serves the bank console (static app) from the node's own origin, with a strict Content Security Policy |
| Bank API | Officer sign-in, financing inbox, loan approval, portfolio, listing approval, release and enforcement actions, claims view. A **loan-booking API** for the bank's own loan system, with its own API key: check a shipment, register a claim-only loan, and close it (release the claim) |
| Bank DB | Loans (client, amount, tenor, terms, collateral method), claim secrets, nonces, one-time key paths, saga state, audit log |
| Event intake | Polls the platform's event feed for financing requests and listing approvals |
| Key manager | One-time pledge keys by **hardened** derivation (no extended public key ever leaves the node); the Cardano member key (Bank C, for Mode A release and tUSD-D minting); the Midnight member secret |
| Midnight client | Midnight.js providers (wallet, indexer, proof server, private state) and the contract wrapper; headless wallet with tNIGHT registered for DUST |
| Signing policy | Refuses to sign any Cardano transaction that does not exactly match an approved action (saga step 8). Refuses `releaseClaim` while the claim's one-time key still holds a pledge on Cardano, except as saga compensation |
| Saga runner | Runs [§7](#7-cross-chain-protocol) with persisted state, compensation and crash recovery |
| Reconciliation | Every 10 minutes: renews claims, and compares loans, claims and pledges |

A bank node never sends loan amounts, client data or terms to the platform. It sends only signed transactions and the public fields the contracts need.

---

## 10. AI document check

### 10.1 Pipeline

1. **Ingest.** The exporter uploads the commercial invoice, packing list, bill of lading and the letter-of-credit terms (PDF). Files are hashed (SHA-256) and stored encrypted.
2. **Extract.** One Claude Opus 5.5 request per document through the Anthropic TypeScript SDK, with the PDF as a document block and **structured outputs** (a JSON schema per document type). Adaptive thinking is on and effort is set explicitly to `medium`. Server-side refusal fallbacks are enabled. For every field the model returns the **value, the exact source quote and the page**.
3. **Ground.** The service extracts the PDF text layer itself and checks that each quote appears in it and that the value appears in the quote. Ungrounded values are flagged and never used by the rules. A scanned PDF without a text layer is marked "needs human confirmation".
4. **Decide.** A versioned, deterministic rules engine (TypeScript) compares documents with each other and with the LC terms. The model never decides pass or fail.
5. **Screen** (stretch goal). Party names and the vessel are matched against a bundled snapshot of public sanctions lists (OFAC SDN and the UN consolidated list) with fuzzy matching. A potential match is flagged for human review, never auto-blocked.
6. **Report.** The report is serialised as canonical JSON (RFC 8785), hashed with blake2b-256, and signed by the checker's Ed25519 key. The public key is shown on the verify page. The hash is written on-chain when a bank pledges the title.

### 10.2 Rules (ruleset `2026.12`)

| ID | Rule | Source |
| --- | --- | --- |
| R01 | Invoice issued by the beneficiary and made out to the applicant | UCP 600 art. 18(a) |
| R02 | Invoice amount does not exceed the LC amount (5% tolerance only if the LC allows) | UCP 600 art. 18(b), 30 |
| R03 | Goods description on the invoice corresponds with the LC | UCP 600 art. 18(c) |
| R04 | Data in all documents does not conflict | UCP 600 art. 14(d) |
| R05 | Shipment date on or before the latest shipment date | LC terms |
| R06 | Documents presented within 21 days of shipment and before LC expiry | UCP 600 art. 14(c) |
| R07 | B/L shows the port of loading and discharge stated in the LC | UCP 600 art. 20(a)(iii) |
| R08 | B/L is "clean" (no clause declaring defective goods) | UCP 600 art. 27 |
| R09 | Quantities match between invoice and packing list | Consistency |
| R10 | Consignee and notify party consistent with the LC | LC terms |
| R11 | Vessel and voyage on the B/L match the carrier-issued title | Consistency with Cardano title |
| R12 | No sanctions potential match on parties or vessel (stretch goal) | Screening |

### 10.3 Prompt-injection defences

- The system prompt tells the model that documents are data, and that any instruction inside them must be ignored and reported.
- The model's only output is the structured extraction schema; it has no tools.
- Grounding means a value invented or "instructed" by hidden text fails unless that text really appears in the document. Flagging values that come from text invisible on the rendered page (white or tiny text) is a stretch goal.
- The rules engine, not the model, decides.

### 10.4 Report shape

```json
{
  "schema": "clearshade.check/v1",
  "titleId": "…",
  "documents": [{ "type": "invoice", "sha256": "…", "fields": { "amount": { "value": "48500.00", "quote": "TOTAL USD 48,500.00", "page": 1, "grounded": true } } }],
  "rules": [{ "id": "R06", "result": "pass", "detail": "Presented 9 days after shipment" }],
  "sanctions": { "result": "clear", "listsVersion": "2026-12-01" },
  "outcome": "pass" ,
  "model": "claude-opus-5-5",
  "rulesetVersion": "2026.12",
  "createdAt": "…"
}
```

---

## 11. User interfaces

Two front ends share one design system (`packages/ui`):
- **The platform web app** (Next.js) holds the carrier, exporter and importer portals, the admin screens and the public verify page.
- **The bank console** (a static React app) is served by each bank node from its own origin.

The design system uses Tailwind CSS with shadcn/ui components, an accessible palette (WCAG 2.2 AA contrast), keyboard navigation, and responsive layouts down to tablet width.

### 11.1 Portals and screens

| Portal | Screens |
| --- | --- |
| **Sign-in** | Email and password; demo role picker when `DEMO_MODE=true` |
| **Carrier** | Title list with status filters · Issue title form (B/L number, vessel, voyage, ports, parties, containers, B/L PDF) · Title detail with timeline · Surrender requests queue (approve and co-sign) · API keys |
| **Exporter** | Dashboard (titles, checks, financing, sales) · Title detail · Document upload · AI report viewer (each field beside its source quote, rule results, discrepancies) · Request financing (choose bank, share report) · Create listing (Mode A or B, buyer, price, expiry) · Confirm funds received (Mode A) · Activity timeline |
| **Bank console** (served by each bank node) | Financing inbox · Due-diligence panel (live Cardano status, carrier membership, bill number checked against the chain, AI report signature, Midnight "already financed?" result) · Approve loan (amount, tenor, collateral method: claim only, or claim and pledge) with saga progress stepper · Check a shipment by carrier and bill number, with or without a title · Portfolio of loans and pledged titles · Approve or cancel listing terms · Mode A release (importer's bank) · Enforce on default · Claims (expiry, renewal, release) · Reconciliation alerts |
| **Importer** | Connect wallet (Lace or Eternl, CIP-30) · Offers addressed to me · Pay and receive title (Mode B, wallet signs) · Mode A status · My titles · Surrender to carrier |
| **Verify (public)** | Reads the chain through Koios, **never the platform's database or API**. Koios does not answer browsers (see [§17](#17-open-items-to-verify)), so the reads go through the web app's read-only relay `/api/chain`, which forwards only `tip`, `asset_utxos`, `asset_txs` and `tx_info`, holds no key and reads no session · Search by title ID, or scan the QR code on the bill (it carries the title ID and the document salt) · Status, carrier, holder (pseudonymous), pledged or not · History with explorer links · Drop the PDF to check it against the on-chain commitment; it is hashed locally and never uploaded |
| **Admin (consortium)** | Stretch goal; scripts otherwise. Members on Cardano and Midnight · Registry updates (multisig) · System health · Audit log |

### 11.2 Interaction patterns

- **Transaction progress.** Every on-chain action shows a stepper: built → signed → submitted → confirmed, with explorer links (Cardano Preprod explorer and the Midnight explorer) as soon as a hash exists.
- **Privacy labels.** Each screen marks data as "public on Cardano", "private to your bank" or "off-chain", so users and judges see the privacy model.
- **Errors.** Plain-language messages mapped from problem-details types, with a retry where it is safe.
- **Empty and loading states** for every list.
- **Demo helpers** (only with `DEMO_MODE=true`): role switcher and a "reset demo" action that reseeds the database without touching chain history.

---

## 12. Security and threat model

### 12.1 Threats and mitigations

| # | Threat | Mitigation | Where |
| --- | --- | --- | --- |
| T1 | Carrier mints a title into a wallet to escape the lock | Mint must output to the title script's enterprise address | `title` mint |
| T2 | Transfer or other action clears a pledge | Field-level datum checks per redeemer | `title` spend |
| T3 | List then cancel to drop the pledge | Pledge carried in Listed and restored on cancel | `title` spend |
| T4 | Fake member registry | Registry found only via the one-shot auth NFT | All validators |
| T5 | One payment settles two titles | One title input per transaction, counted by payment credential; payments tagged with the title's out-ref | `title` spend |
| T6 | Junk tokens, redirection or staking-part tricks lock or steal a title | Continuing output at exactly the input address with title + ADA only; titles minted only to the enterprise address; forged UTxOs unspendable | `title` spend |
| T7 | Second loan on an altered bill number | Bill number checked against the carrier's `bl_commitment` on Cardano; member B/L lookup for presentations without the title; normalisation; minimal key fields. For a claim-only loan with no title, the bank's own document examination confirms the bill (stated assumption, [§2.3](#23-scope)) | Bank node, platform, bank |
| T8 | Carrier issues two titles for one bill | Midnight key is per bill, so the second claim is refused; carriers are accountable members. Limit: house and master bills give two keys (roadmap: container keys) | Midnight registry |
| T9 | Bank registers a claim without lending, to block a rival | Block-time expiry; one-year lifetime cap; audit commitment the auditor can test without the bank's help | Midnight contract |
| T10 | Cardano reveals the lender | One-time keys; fee sponsor; claim commitment instead of the Midnight key; tUSD-D burned in place. The operator still knows which bank an exporter approached (stated) | Bank node, platform |
| T11 | Pepper leak lets outsiders test shipments | Pepper held only by bank nodes; never enters a proof; rotation procedure on the roadmap; production: oblivious PRF | Consortium |
| T12 | Platform tricks a bank node into signing | Node verifies chain state and the exact transaction before signing | Bank node policy |
| T13 | Mode A release without paying the exporter | The holder must sign every `ConfirmRelease`, with the importer's bank and the lender if pledged; terms committed by `terms_hash` | `title` spend |
| T14 | Prompt injection in documents | Structured output, grounding, rules decide | AI service |
| T15 | Custodial key theft or misuse | Envelope encryption, isolated module, intent-bound signing, audit log; production: KMS or HSM | Custody |
| T16 | API abuse | Per-caller API keys with scopes, rate limits, idempotency on transaction endpoints, input validation | API |
| T17 | Spoofed events or webhooks | Event feed read with the node's own API key over TLS; webhooks signed with HMAC and a five-minute replay window | API, bank node |
| T18 | Secrets committed to git | `.env` ignored, `.env.example` only, secret scanning in CI | Repo |
| T19 | Session hijacking, CSRF, XSS | httpOnly SameSite cookies, CSRF tokens, strict Content Security Policy, output encoding | Web, API |
| T20 | Chain rollback after a "confirmed" step | Confirmation depth; the indexer re-syncs a title whose block was rolled back | Worker |
| T21 | A pledge without a Midnight claim (a signed pledge lands after compensation, or the claim expires first) | Pledges valid for 10 minutes; compensation only after the window and a chain read; automatic renewal; no release while pledged; crash recovery from the chain | Bank node |
| T22 | Lender cannot enforce on default | `Enforce` after `enforceable_after`; the lender can cancel listings | `title` spend |
| T23 | Custody signs a pledge the exporter never asked for | Pledge witness only against an open financing request from this exporter to that bank for this title | Custody |
| T24 | Platform-served code reads a bank's loan data | Bank console served by the bank node from its own origin | Bank node |
| T25 | Exporter sells or transfers a title while a claim-only loan is open | Not prevented, by design: the bank chose not to lock the title. The claim still stops other member banks lending on the shipment. A bank that needs control of the goods pledges the title | Bank's choice ([§7.4](#74-claim-only-loans)) |

### 12.2 Keys

| Key | Held by | Purpose |
| --- | --- | --- |
| Registry admin keys (3) | Consortium members | Update the registry (2 of 3) |
| Carrier member key | Custody (demo) | Issue titles, co-sign surrender |
| Holder keys | Custody (exporter), wallet (importer) | Transfer, pledge, list, buy, confirm Mode A release |
| Bank one-time keys | Bank node, hardened derivation | Pledge, approve listing, release, enforce |
| Bank member key (Cardano) | Bank node | Mode A release, tUSD-D minting |
| Bank member secret (Midnight) | Bank node | Membership proof; source of the bank's audit tag |
| Member audit tags | Consortium auditor | Identify the bank behind a claim, under consortium rules |
| Fee sponsor key | Platform | Pays fees and collateral |
| Checker key (Ed25519) | AI service | Signs reports |
| Midnight admin secret | Consortium | Add and remove members |

---

## 13. Production readiness

| Area | Practice |
| --- | --- |
| Configuration | Every service validates its environment with zod at start-up and refuses to start if anything is missing; `.env.example` documents each variable |
| Logging | pino JSON logs, request IDs propagated to bank nodes, redaction of keys, tokens and document content |
| Health | `/healthz` (process) and `/readyz` (database, Koios, proof server, Midnight indexer reachable) |
| Audit | Append-only `audit_log` in the platform and each bank node: who did what, when, with which transaction |
| Reliability | Idempotency keys on transaction endpoints; job retries with backoff; saga compensation and crash recovery from the chain; graceful shutdown that finishes in-flight jobs |
| Data | Migrations with Drizzle; seed script; daily backup command documented |
| Performance | Indexed queries; the verify page caches chain reads for 20 s |
| CI | GitHub Actions: `aiken check`, Compact compile and tests, TypeScript typecheck, ESLint, Prettier, Vitest, secret scan |
| Local setup | `pnpm run setup` checks tools and versions, copies `.env.example`, starts Docker Compose, runs migrations and seeds |
| Licence and policy | Apache 2.0 licence; `SECURITY.md` for reporting issues |
| Pepper rotation (roadmap) | Bank nodes keep every past pepper and check each epoch's key; active claims are re-registered under the new pepper before the old one is retired |

---

## 14. Business model and adoption

The judging rules ask for a credible payer and a realistic path to use. The figures below are assumptions to test in interviews, not evidence.

| Question | Answer |
| --- | --- |
| Who pays | **Banks**, per financed shipment (the registry check and claim, plus the pledge and release when the title is pledged). Banks already spend staff time checking documents and absorb fraud losses, so a per-shipment fee is easy to compare. Carriers pay a small issuance fee, or nothing during a pilot to drive adoption. Exporters pay nothing directly. |
| Assumed pricing | US$10–25 per financed shipment for banks; US$1–3 per title for carriers (to validate) |
| Who runs it | ClearShade operates the platform. A **consortium of member banks** governs membership and the pepper through the registry admin multisig. |
| First pilot | One trade lane (Colombo tea or apparel exports to the EU), two banks, one carrier or freight forwarder. Start with the financing check on claim-only loans called from the banks' own loan systems; then titles with Mode A, so no tokenised money is needed. Phases in [ADOPTION.md](ADOPTION.md) |
| Next steps | Tokenised deposits for Mode B when a regulator allows it; DCSA PINT interoperability with other eBL platforms; more lanes and banks |
| Legal basis | Electronic transferable records are recognised where the law provides for them: Singapore adopted the UNCITRAL MLETR in 2021, and the UK passed its own Electronic Trade Documents Act in 2023. Sri Lanka has not adopted the MLETR, and its Electronic Transactions Act does not provide for transferable documents, so a pilot keeps the paper bill as the legal document. Research, not legal advice: [§17](#17-open-items-to-verify). |

---

## 15. Repository layout and tech stack

```text
clearshade/
├─ contracts/
│  ├─ cardano/           Aiken project: validators/{registry,title,deposit}.ak, lib/, tests
│  └─ midnight/          Compact contract, managed/ (compiled output of the deployed version), simulator tests
├─ packages/
│  ├─ shared/            zod schemas, types, normalisation, hashing, constants
│  ├─ ui/                Shared React components and design tokens
│  ├─ cardano/           Mesh transaction builders, datum codecs, blueprint loader
│  └─ midnight/          Midnight.js providers and contract wrapper
├─ apps/
│  ├─ web/               Next.js: carrier, exporter, importer and admin portals; verify page
│  ├─ bank-console/      Static React app (Vite) served by each bank node
│  ├─ api/               Fastify platform API
│  ├─ worker/            AI checks, indexer, confirmations
│  └─ bank-node/         Bank API, console host, saga, signing policy, Midnight client
├─ simulators/           Carrier and bank back-office simulators
├─ deployments/          preprod.json (script hashes, addresses, reference UTxOs)
├─ infra/                docker-compose.yml, Dockerfiles
├─ scripts/              setup, deploy, seed, demo reset
├─ docs/                 DESIGN.md, BUILD-PLAN.md, SETUP.md, ADOPTION.md, API.md, images/
├─ .github/workflows/    CI
├─ .env.example
├─ LICENSE               Apache 2.0
├─ SECURITY.md
└─ README.md
```

| Layer | Technology |
| --- | --- |
| Smart contracts | Aiken (Plutus V3); Compact |
| Off-chain chain access | Mesh SDK with Koios; Midnight.js, Midnight wallet SDK, proof server, indexer |
| Backend | Node.js LTS, TypeScript (strict), Fastify, zod, Drizzle ORM, PostgreSQL, pg-boss, pino |
| AI | Anthropic TypeScript SDK, Claude Opus 5.5, structured outputs; pdf.js for the text layer |
| Frontend | Next.js (App Router) for the platform, Vite for the bank console; React, Tailwind CSS, shadcn/ui, TanStack Query, react-hook-form; importer wallet through Mesh's `BrowserWallet` (CIP-30) in a small hook of our own |
| Tooling | pnpm workspaces, Turborepo, Vitest, Playwright (smoke), ESLint, Prettier, Docker Compose, GitHub Actions; Yaci DevKit for a local Cardano network in integration tests |
| AI-assisted Midnight development | MidSkills (`npx skills add Kali-Decoder/Midnight-skills -y`) and the in-browser Compact IDE from the Midnight workshop, plus the official Midnight Expert plugins for Claude Code. The `midnight-mcp` package is deprecated, and the old `example-counter`, `example-bboard` and `create-mn-app` starters are archived |
| Windows | The Compact compiler does not run natively on Windows, so Midnight work runs in WSL 2 (Ubuntu) or the repository's dev container |

### 15.1 Pinned versions

Checked against the npm registry, GitHub releases and Docker Hub on 9 December 2026. Versions are pinned exactly in `package.json`, `aiken.toml`, the Compact pragma and `docker-compose.yml`.

| Tool | Version | Note |
| --- | --- | --- |
| Node.js | 22 LTS (22.12 or later) | Node 23 fails with the Midnight toolchain |
| Aiken | 1.1.24; stdlib 4.0.0; fuzz 3.0.0 | stdlib 4 renamed `Value` to `Assets` (`cardano/assets`) |
| Mesh SDK | 1.9.2 for `@meshsdk/core` and its packages | The workshop's API (`MeshTxBuilder`). Mesh 2.0 shipped on 2 December with breaking changes and has no stable React package; upgrading is a roadmap item |
| Koios | Public API `https://preprod.koios.rest/api/v1` through Mesh `KoiosProvider`; optional free token | Cardano Preprod. Replaces Blockfrost, which took no new accounts after 1 Dec 2026 and closes Preprod on 30 Dec 2026 |
| Yaci DevKit | 0.12.0 | Local Cardano network for integration tests |
| Compact | Toolchain 0.37.0, language 0.29 (`pragma language_version 0.29;`), CLI 0.5.3 | Install with `compact update 0.37.0`; Midnight.js 6 rejects 0.36 output |
| Compact runtime | `@midnight-ntwrk/compact-runtime` 0.22.0 | Keeps the old npm scope |
| Midnight.js | 6.0.0 (`@midnightntwrk/midnight-js-*`) | New npm scope; the old `@midnight-ntwrk/midnight-js-*` packages stop at 5.0.1 |
| Midnight wallet | `@midnightntwrk/wallet-sdk` 2.0.1; `@midnightntwrk/dapp-connector-api` 4.1.0 | Headless wallet in each bank node |
| Proof server | `midnightntwrk/proof-server:9.0.2` | Never `latest`; the 10.0 tags are pre-releases |
| Midnight Preview | Node `https://rpc.preview.midnight.network`; indexer `https://indexer.preview.midnight.network/api/v4/graphql` | Relaunched as a new chain on 7 November 2026 |
| Browser wallets | Lace 2.x (Cardano and Midnight in one extension); Eternl | Lace no longer sets `window.midnight.mnLace`; the web app does not need the Midnight wallet |
| Anthropic SDK | `@anthropic-ai/sdk` 1.18.0 | Model `claude-opus-5-5` |
| Next.js | `next` 16.5.1 (App Router, Turbopack); `react` and `react-dom` 19.3.1 | Next 16 renames `middleware.ts` to `proxy.ts`; every page is rendered per request so the CSP nonce applies |
| Tailwind CSS | `tailwindcss` and `@tailwindcss/postcss` 4.3.5 | Version 4: tokens live in `packages/ui/src/tokens.css` (`@theme`); the app's CSS needs an `@source` line for `packages/ui/src` |
| UI primitives | `radix-ui` 1.8.4; `clsx` 2.1.1; `tailwind-merge` 3.7.3 | Components written in the shadcn/ui style, by hand: the shadcn CLI is not used, so there is no CLI version to pin |
| 3D art | Blender 5.3.1 (build tool only, not a dependency) | The container ship and the cargo containers on the pages are modelled and rendered by `apps/web/scene-src/build_cargo.py`; its output is the six WebP files in `apps/web/public/art`. No downloaded model or stock picture, and no 3D library in the browser |
| Typeface | `@fontsource-variable/instrument-sans` 5.3.1 (SIL Open Font License 1.1) | Self-hosted (the CSP allows fonts from this site only) |
| Data and forms | `@tanstack/react-query` 5.108.7; `react-hook-form` 7.93.0; `@hookform/resolvers` 7.0.12; `zod` 4.6.7 | The same zod major as the API (#6, #13) |
| UI tests | `@testing-library/react` 16.3.3; `@testing-library/user-event` 14.6.14; `@testing-library/jest-dom` 8.0.0; `jsdom` 31.0.1; `axe-core` 4.14.1 | axe-core is called directly; no jest-axe wrapper |
| Bank console build | `vite` 8.4.2; `@vitejs/plugin-react` 6.3.1; `@tailwindcss/vite` 4.3.5; `react-router` 8.5.3; `get-nonce` 1.0.1 | A static app with no server of its own (#36). React Router 8 needs Node 22.22 or later. `get-nonce` hands the page's CSP nonce to the Radix code that adds a `<style>` when a dialog opens |
| Bank node HTTP | `fastify` 5.12.8; `@fastify/static` 11.0.0; `@fastify/helmet` 13.2.1 | The console host in `apps/bank-node/src/console-host.ts` (#36); the node's own server (#30) uses the same Fastify |
| End-to-end tests | `@playwright/test` 1.65.2 | Only in the `e2e` package (#62). Run by hand with `pnpm e2e:smoke`, never on a push. Its browsers are installed separately with `pnpm --filter @clearshade/e2e exec playwright install chromium` |

---

## 16. Decision log

| Date | Decision | Replaces |
| --- | --- | --- |
| 9 Dec 2026 | Settlement merged into the `title` validator as a Listed state | A separate `settlement` escrow contract |
| 9 Dec 2026 | On-chain registry with a one-shot auth NFT | Member keys fixed as contract parameters |
| 9 Dec 2026 | Midnight key uses only carrier code and normalised bill number | Key with voyage and container IDs |
| 9 Dec 2026 | Loan data held only in bank nodes; bank console calls its node directly | Bank data passing through the platform API |
| 9 Dec 2026 | Demo shows the second-financing attempt as an invoice-finance request to Bank B | Bank B asked against the same title only |
| 9 Dec 2026 | Midnight Preview for the live demo, local network for development | Midnight Preprod (now Blockfrost-only, slow first sync) |
| 9 Dec 2026 | Koios for Cardano Preprod reads, evaluation and submission (#10) | Blockfrost: in maintenance since 1 Dec 2026, no new accounts, Preprod closes 30 Dec 2026; Demeter needs an account |
| 9 Dec 2026 | Claim expiry checked in the circuit against block time, with a sealed one-year lifetime cap (`max_claim_life`) | Expiry enforced by bank nodes and a consortium `pruneExpired` circuit; uncapped renewal |
| 9 Dec 2026 | Member set as a plain `MerkleTree` with hashed member secrets, as in the official `voting` example | Member public keys as leaves |
| 9 Dec 2026 | Mesh pinned to 1.9.2; importer wallet through `BrowserWallet` | Mesh 2.0 and the Mesh React package |
| 9 Dec 2026 | Mode A stores a salted `terms_hash`; amounts appear on-chain only in Mode B | Plain amounts in every listing |
| 9 Dec 2026 | The holder signs every Mode A release | Banks alone could release a pledged title |
| 9 Dec 2026 | `Enforce` after `enforceable_after`; the lender, or anyone after expiry, can cancel a listing | No enforcement path for the lender |
| 9 Dec 2026 | `bl_commitment` in the title datum and carrier codes in the registry; member B/L lookup | Key inputs taken from the platform DB |
| 9 Dec 2026 | Audit commitment from an audit tag the auditor holds | Identity commitment the bank had to open itself |
| 9 Dec 2026 | Pepper rotation left out of the build | `rotatePepper` circuit and pepper epochs |
| 9 Dec 2026 | Pledge transactions valid for 10 minutes; compensation only after reading the chain; automatic claim renewal | Compensation after a deadline; renewal optional |
| 9 Dec 2026 | Titles at the enterprise script address; title inputs counted by payment credential | Address left open |
| 9 Dec 2026 | Bank console served by each bank node | Bank console inside the platform web app |
| 9 Dec 2026 | Bank nodes poll an event feed; webhooks are a stretch goal | Webhooks as the main channel |
| 9 Dec 2026 | Shipment key computed with HMAC-SHA-256 in the bank node; the circuit sees only the key | Key hashed inside the circuit |
| 9 Dec 2026 | Licence: Apache 2.0, as in the workshop slides (team decision) | MIT, mentioned in a Project Catalyst proposal |
| 9 Dec 2026 | Bill-number normalisation fixed as NFKC, separator removal, O/I/L folding, A-Z0-9 only and leading-zero stripping of the trailing digits; Mode A terms are exactly `price`, `lender_amount`, `currency`, `remittance_account` in RFC 8785 canonical JSON. Both frozen by `packages/shared/test-vectors/v1.json` | Informal normalisation rule; terms format left open |
| 9 Dec 2026 | Bank-first financing check: every loan is registered on Midnight at booking, whatever the collateral; pledging the title is optional; the bank's own process confirms documents are genuine ([§7.4](#74-claim-only-loans)) | Every financing pledged the title, and requests always came through the platform |
| 9 Dec 2026 | Build in the private repository `JaninduRSD/BlockChainHack`; push the full history to the submission repository `CoinCeylon/ClearShade` before the deadline | Building in the public team repository or a public fork from day one |

---

## 17. Open items to verify

| Item | Owner | Needed by |
| --- | --- | --- |
| The unit of Midnight block time (seconds or milliseconds) used by `blockTimeLt` and `blockTimeGte`; confirm in the first simulator test and set `max_claim_life` to match | Midnight workstream | Wed 9 Dec |
| That the `voting` example's Merkle membership pattern compiles unchanged under toolchain 0.37.0 | Midnight workstream | Wed 9 Dec |
| That Midnight Preview stays stable through 14 December (it was relaunched on 7 November); if not, demo on the local network and show a recorded Preview run | Midnight workstream | Daily |
| Whether shielded DUST fee payment hides the paying bank's wallet; if not, whether one consortium fee wallet can pay DUST for every bank's transactions | Midnight workstream | Thu 10 Dec |
| Two or three interviews (trade-finance banker, freight forwarder, exporter) to test pricing assumptions | Pitch | Sat 12 Dec |

**Sri Lanka's legal position on electronic transferable records (researched 10 December 2026).** This is research from public sources. It is **not legal advice**, and a lawyer qualified in Sri Lanka must confirm it before any real use.

- **The Electronic Transactions Act does not exclude bills of lading, and does not provide for them either.** The Act (No. 19 of 2006, amended by No. 25 of 2017) says that no electronic record is denied legal effect because it is electronic (section 3), and that an electronic record can meet a requirement of writing (section 4), of an original (section 5) and of a signature (section 7). Section 23 lists what the Act does not apply to: wills, a telecommunication licence, bills of exchange, certain financial-market matters, powers of attorney, trusts, sales of immovable property, and anything the Minister adds by regulation. A bill of lading is not on that list. But the Act has no rule for what makes a paper bill of lading a document of title: that one person holds it, and that it passes by endorsement and delivery. The Act gives effect to the UN Convention on the Use of Electronic Communications in International Contracts, and Article 2(2) of that Convention says it does not apply to bills of lading or to any transferable document.
- **Sri Lanka has not adopted the UNCITRAL Model Law on Electronic Transferable Records (MLETR).** UNCITRAL's status page lists legislation based on or influenced by the Model Law in 13 States, and Sri Lanka is not among them. We found no announcement of a plan to adopt it. A search that finds nothing does not prove there is no plan.
- **What others did.** Singapore amended its Electronic Transactions Act in 2021 "to adopt" the Model Law; the new part names bills of lading and came into operation on 19 March 2021. The United Kingdom passed its own Electronic Trade Documents Act 2023, in force from 20 September 2023: a person may possess, indorse and part with possession of an electronic trade document, and it has the same effect as the paper one. UNCITRAL lists the UK Act as influenced by the Model Law, not as an adoption of it.
- **What practice shows.** UN ESCAP's 2026 working paper on Sri Lanka finds that banks do not accept electronic bills of lading for trade finance and that Customs relies on paper, and says of the Act that "there are questions about whether it fully covers eBL requirements. In the absence of explicit statutory recognition, stakeholders remain cautious."
- **What this means for a pilot.** (1) The financing check (the first rollout phase in [ADOPTION.md](ADOPTION.md)) does not depend on any of this: the bank lends on its usual paper documents and only registers a claim. (2) A ClearShade title must not be presented as a bill of lading under Sri Lankan law. In a pilot the paper bill, or the carrier's own electronic bill under its rulebook, stays the legal document, and the on-chain title is a record that the members agree by contract to follow. (3) Questions for a lawyer: whether such a contract binds a party who is not a member, for example a buyer of the cargo or a liquidator; which law should govern it; and what Customs and the Central Bank require.
- **Not checked.** Regulations made under section 24 of the Act; Sri Lanka's legislation on carriage of goods by sea and on bills of lading; the declaration Sri Lanka made when it ratified the Convention; case law.
- **Sources.** Electronic Transactions Act, No. 19 of 2006: [section 23](https://www.commonlii.org/lk/legis/num_act/et19o2006281/s23.html) and the [Electronic Transactions (Amendment) Act, No. 25 of 2017](https://www.parliament.lk/uploads/acts/gbills/english/6053.pdf) (Parliament of Sri Lanka). UN General Assembly resolution 60/21, [text of the Convention](https://treaties.un.org/doc/source/docs/A_RES_60_21-E.pdf), Article 2(2). UNCITRAL, [status of the MLETR](https://uncitral.un.org/en/texts/ecommerce/modellaw/electronic_transferable_records/status). Singapore Statutes Online, [Electronic Transactions (Amendment) Act 2021](https://sso.agc.gov.sg/Acts-Supp/5-2021). UK, [Electronic Trade Documents Act 2023](https://www.legislation.gov.uk/ukpga/2023/38/enacted), sections 3 and 8. UN ESCAP (2026), [Early adoption of electronic bills of lading: evidence from Sri Lanka](https://www.unescap.org/kp/2026/early-adoption-electronic-bills-lading-evidence-sri-lanka). All read on 10 December 2026.

**Resolved on 9 December:** the licence (Apache 2.0), the submission repository (`CoinCeylon/ClearShade`, see §16) and the organisers' questions on repository, visibility, video and submission, the Midnight network (Preview), tool versions ([§15.1](#151-pinned-versions)), the Compact standard-library names (`persistentHash`, `persistentCommit`, `MerkleTree`, `merkleTreePathRoot`, `Map`), and block time in circuits (`blockTimeLt`, `blockTimeGte`). There is still no usable Cardano–Midnight bridge: the node's bridge module ships switched off, so the saga in [§7](#7-cross-chain-protocol) stands.

**Koios and browsers (checked 9 December 2026):** Koios's public API does not accept browser requests. Its preflight answer allows any origin, but the real `GET` and `POST` answers carry no `Access-Control-Allow-Origin` header, so a browser discards them (seen with `curl` and from a page in Chrome, on Preprod and mainnet alike). The verify page therefore reads through a read-only relay in the web app, `/api/chain/tip` and `/api/chain/asset_utxos` ([#18](https://github.com/JaninduRSD/BlockChainHack/issues/18)): a fixed upstream address, only those two calls, request bodies rebuilt from validated values, no cookie or header passed in either direction, answers kept for 20 seconds, and a limit per caller. The verifier still trusts Cardano's data and not the platform's database; what it now also relies on is that the web app relays Koios's answer unchanged, which anyone can check against a block explorer. The history on the verify page ([#48](https://github.com/JaninduRSD/BlockChainHack/issues/48)) adds two more calls under the same rules: `/api/chain/asset_txs` (a `GET` that takes only the policy ID and asset name) and `/api/chain/tx_info` (at most ten transaction hashes a call, and only the seven fields the page reads).

**Block time is in seconds (settled 10 December 2026, #12).** This answers the first two rows of the table above.

- **The unit.** `blockTimeLt` and `blockTimeGte` compare whole seconds since the Unix epoch. Evidence: (1) in `@midnight-ntwrk/compact-runtime` 0.22.0 the block context a circuit runs against has the field `secondsSinceEpoch`, and `createCircuitContext` sets it to `Math.floor(Date.now() / 1000)` when no time is given; the compiled `blockTimeLt` is a less-than against that value. (2) The first simulator test, `block_time_unit_is_confirmed` in `contracts/midnight/src/test/financing-registry.test.ts`, runs `registerClaim` on the runtime's own clock: a `registered_at` in seconds is accepted, and the same instant in milliseconds is refused with "registered_at is in the future". (3) The official `voting` example agrees: it adds `172800` to a deadline for 48 hours, and its command line turns the indexer's block `timestamp`, which is in milliseconds, into block time with `Math.floor(ts / 1000)`.
- **What follows from it.** `contracts/midnight/src/constants.ts` has `BLOCK_TIME_UNIT = "seconds"`, `ONE_HOUR = 3600` (the literal in `registerClaim`) and `MAX_CLAIM_LIFE = 31536000` (365 days, the constructor's argument). A time read from the indexer goes through `toBlockTime` (milliseconds to seconds) before it reaches a circuit.
- **Still to see on a network.** `pnpm midnight:smoke --network undeployed` repeats check (2) against a node, with `registered_at` taken from the indexer's latest block. The script is written and tested against the simulator; it has not been run against a node yet, and its first run is to be recorded in #12.
- **The `voting` membership pattern under toolchain 0.37.0.** It compiles unchanged: a hidden `MerkleTreePath<10, Bytes<32>>` from a witness, `path.leaf` compared with the caller's own leaf, and `members.checkRoot(merkleTreePathRoot<10, Bytes<32>>(path))`. Only the leaf-match result and the root are disclosed.
- **The indexer's block timestamp (#29).** The indexer's v4 schema calls a block's `timestamp` "the UNIX timestamp" and does not name its unit; the official examples treat it as milliseconds. The claims reader in `packages/midnight` does not rest on that: `blockTimeFromIndexer` takes a value from 10^11 up as milliseconds and a smaller one as seconds (10^11 seconds is the year 5138; 10^11 milliseconds is March 1973). The reader has not been run against a real indexer yet.
