# ClearShade build plan

**Window:** Wednesday 9 December to Monday 14 December 2026, 12:00 noon Sri Lanka time (submission deadline).
**Rule of the plan:** prove the risky chain work by script first, decide at a fixed go/no-go point, freeze the validators there, freeze features early, and submit a day before the deadline.

The technical design these tasks implement is in [DESIGN.md](DESIGN.md). Tool versions are pinned in [DESIGN.md §15.1](DESIGN.md#151-pinned-versions).

## 1. Milestones and gates

| When | Gate | Pass criteria |
| --- | --- | --- |
| Wed 9 Dec, 22:00 | **Foundations** | Monorepo builds in CI. `registry` and `deposit` validators pass their tests and are deployed to Cardano Preprod. Compact 0.37.0 works (in WSL 2 on Windows); `financing_registry` with `registerClaim` and `releaseClaim` passes simulator tests and is called by script on the local Midnight network. A bank wallet holds tNIGHT on Midnight Preview, registered for DUST. API and web app start with sign-in |
| Thu 10 Dec, 21:00 | **Go / no-go** | **By script, on the public test networks:** (1) a title minted into the contract, (2) a Midnight claim registered by a bank node on Preview, (3) a pledge carrying the claim commitment, (4) a transfer of the pledged title rejected by the Cardano node, (5) an atomic Buy that pays the lender first. **Validators are frozen after this gate** |
| Fri 11 Dec, 22:00 | **Feature complete** | The whole demo runs end to end on the test networks through the UI: Mode B live, Mode A through the bank console |
| Sat 12 Dec, 20:00 | **Freeze** | No new features. Only fixes, tests, documentation and the demo |
| Sun 13 Dec, 20:00 | **Submitted** | Video uploaded, README final, repository tagged `v1.0.0`, submission sent |
| Mon 14 Dec, 12:00 | Deadline | Buffer only |

### At the go/no-go point

| Result | Action |
| --- | --- |
| All five pass | Freeze the validators, record their hashes, continue with the full plan |
| Midnight item (2) fails | Run the registry contract on the local Midnight network for the demo, say so in the README, and keep trying Preview in parallel until Saturday |
| Any Cardano item fails | Stop new work; everyone helps fix it; cut from the cut list (section 4) until Friday's plan fits. The validator freeze moves to the moment the fix passes |

**Why the validators freeze on Thursday.** Any change to `title` changes its policy ID. That strands every demo title and breaks every explorer link. A fix after the freeze means redeploying and re-running the demo from scratch, so it needs the whole team's agreement.

## 2. Workstreams

The work splits into four streams that can run in parallel once the foundations exist. With fewer people, merge W1 with W3 and W2 with W4.

| Stream | Owns | Main outputs |
| --- | --- | --- |
| **W1 Cardano** | `contracts/cardano`, `packages/cardano` | Three validators, tests, deployment script, Mesh transaction builders, datum codecs |
| **W2 Midnight and bank node** | `contracts/midnight`, `packages/midnight`, `apps/bank-node` | Compact contract, simulator tests, Midnight.js wrapper, saga, signing policy, reconciliation, bank API |
| **W3 Platform** | `apps/api`, `apps/worker`, `simulators` | API, auth, custody, fee sponsor, transaction assembly, event feed, indexer, AI check |
| **W4 Experience** | `apps/web`, `apps/bank-console`, `packages/ui`, `docs`, demo | All portals, the bank console, verify page, design system, README, setup guide, video, pitch |

Shared first task for everyone (Wed morning, about 2 hours): scaffold the monorepo, licence, CI, Docker Compose and the `shared` package so that the streams never block each other.

## 3. Day-by-day tasks

### Wednesday 9 December: foundations

**Everyone (first)**
- [ ] pnpm workspace and Turborepo; Node 22 LTS; TypeScript strict config; ESLint and Prettier
- [ ] `LICENSE` (Apache 2.0), `.env.example`, `.gitignore` covering keys and `.env`, `SECURITY.md`
- [ ] GitHub Actions: install, typecheck, lint, test, `aiken check`, Compact compile, secret scan
- [ ] `infra/docker-compose.yml`: PostgreSQL, proof server `9.0.2`, local Midnight network
- [ ] `packages/shared`: zod schemas, hashing helpers, bill-number normalisation and shipment-key HMAC (with tests)
- [ ] Pin every version listed in DESIGN.md §15.1
- [x] Licence decided: Apache 2.0. Submission repository: `CoinCeylon/ClearShade`; we build in the private `JaninduRSD/BlockChainHack` (DESIGN.md §16)
- [x] Organisers' questions answered (repository, visibility, video, submission)

**W1 Cardano**
- [ ] Aiken 1.1.24 project with stdlib 4.0.0; shared types (`TitleDatum` with `bl_commitment`, `Pledge` with `enforceable_after`, `SaleTerms` with `Settlement`, `RegistryDatum` with carrier codes)
- [ ] `registry` validator (Bootstrap mint, Update spend) with tests
- [ ] `deposit` validator with tests
- [ ] `title` mint `Issue` (enterprise address only) and spend `Transfer`, `Pledge`, `ReleasePledge`, `Enforce`, with tests
- [ ] Deploy script: registry bootstrap, reference scripts, `deployments/preprod.json`

**W2 Midnight**
- [ ] WSL 2 (Ubuntu) with the Compact toolchain 0.37.0; proof server 9.0.2 in Docker; MidSkills and the Midnight Expert plugins installed for the coding agent
- [ ] Start from `midnightntwrk/midnight-examples` (the `voting` and `zk-loan` examples); confirm the local network, indexer and wallet work
- [ ] Bank wallet funded from the Preview faucet and registered for DUST generation
- [ ] `financing_registry.compact`: ledger, witnesses, `registerClaim`, `releaseClaim`
- [ ] Simulator tests for both circuits, including the first test that confirms the unit of block time
- [ ] Deploy to the local network and call `registerClaim` by script

**W3 Platform**
- [ ] Fastify skeleton: config validation, logging, problem details, OpenAPI, health endpoints
- [ ] Database schema and migrations (Drizzle); seed organisations, users and API keys
- [ ] Auth: sessions, CSRF, RBAC, API keys, rate limits on sign-in; idempotency on transaction endpoints
- [ ] Custody module: envelope encryption and intent-bound signing, with tests

**W4 Experience**
- [ ] Next.js app and `packages/ui` (Tailwind, shadcn/ui), layout, navigation per role
- [ ] Sign-in and demo role picker
- [ ] Verify page skeleton reading a title in the browser through Koios (check CORS on day one)

### Thursday 10 December: core flows (go / no-go at 21:00)

**W1**
- [ ] `title` spend: `List`, `CancelListing` (holder, lender, or anyone after expiry), `Buy`, `ConfirmRelease` (holder always signs), `Surrender`; mint `Retire`
- [ ] All named loophole tests (DESIGN.md §5.7)
- [ ] Deploy `title` to Preprod
- [ ] Mesh builders: Issue, Transfer, Pledge (10-minute validity), List, Buy; golden CBOR tests
- [ ] Script for the go/no-go run, including the transfer that the node must reject
- [ ] **21:00: freeze the validators**

**W2**
- [ ] `renewClaim`, `addMember`, `removeMember`; audit-commitment test; deploy to Midnight Preview
- [ ] `packages/midnight`: Midnight.js 6 wrapper; indexer read of `claims`
- [ ] Bank node: key manager (hardened one-time keys), signing policy, saga steps 1–11 with persisted state and crash recovery, for both collateral methods (claim only skips steps 7–10; DESIGN §7.4)

**W3**
- [ ] Title endpoints; transaction assembly and witness collection; fee sponsor
- [ ] Event feed; Cardano indexer by policy token; confirmation tracker that marks expired transactions

**W4**
- [ ] Carrier portal: issue title, list, detail with timeline
- [ ] Exporter dashboard and title detail wired to the API
- [ ] Transaction progress component with explorer links
- [ ] Bank console app skeleton (Vite), served by the bank node

**21:00 go/no-go** (section 1)

### Friday 11 December: product complete

**W1**
- [ ] Builders: ConfirmRelease (Mode A), CancelListing, Enforce, Surrender, tUSD-D mint and in-place burn
- [ ] Contract reference in `docs/CONTRACTS.md` (generated from the blueprint plus notes)

**W2**
- [ ] Bank API for the console: inbox, due diligence, approve (with collateral method), portfolio, listing approval and cancel, Mode A release, enforce, claims
- [ ] Loan-booking API for the bank's own loan system: check a shipment, register a claim-only loan, close it
- [ ] Reconciliation job with automatic renewal; three bank configurations (Bank A, Bank B, Bank C) sharing one proof server

**W3**
- [ ] AI check: extraction with structured outputs, grounding, rules R01–R11, signed report
- [ ] Financing requests (sharing the report and bill-number salt with one bank), B/L lookup, listings, cancel and enforce endpoints
- [ ] Carrier and bank back-office simulators using API keys; the bank simulator books a claim-only loan through the loan-booking API

**W4**
- [ ] Exporter: document upload, AI report viewer, financing request, create listing, confirm funds received (Mode A)
- [ ] Bank console screens with saga stepper and privacy labels
- [ ] Importer portal with Lace or Eternl (Mesh `BrowserWallet`, CIP-30): offers, pay, my titles, surrender
- [ ] Verify page: history, explorer links, QR code, local PDF hash check

**22:00 feature complete:** full demo run on the test networks, both modes.

### Saturday 12 December: harden and document (freeze at 20:00)

- [ ] Fix every bug from Friday's full run
- [ ] Security pass: walk through every row of the threat table (DESIGN.md §12) and record how each was checked
- [ ] Clean-machine test of `pnpm run setup` from the README alone (including the WSL 2 steps)
- [ ] Docs: `SETUP.md`, `ADOPTION.md` (who it is for, who pays, rollout), `API.md` (from OpenAPI), `CONTRACTS.md`
- [ ] Final full demo run on the frozen validators; record its explorer links in the README; final status table
- [ ] Pitch deck draft; record answers from industry interviews
- [ ] **20:00 freeze**

### Sunday 13 December: demo and submission

- [ ] Rehearse the demo script (section 5) three times
- [ ] Record the 2–4 minute demo video, plus a full-length backup recording
- [ ] Final README pass; tag `v1.0.0`
- [ ] Push the full history to `CoinCeylon/ClearShade` (issue #56), then confirm it is public, carries the Apache 2.0 licence, and is free of secrets (run the secret scan once more)
- [ ] **Submit by 20:00**

### Monday 14 December

- Buffer until 12:00 noon. Documentation fixes only.

## 4. Stretch goals and cut list

**Stretch goals** are built only if the plan is ahead at the Friday gate:
- The admin portal UI.
- Signed webhooks.
- Sanctions screening (rule R12).
- Flagging invisible text in PDFs.
- Property tests with `aiken-lang/fuzz`.
- A Playwright smoke test.

**Cut list.** If the plan slips, cut in this order, top first. Each cut is stated in the README's "Demo limits".

| Order | Cut | Fallback |
| --- | --- | --- |
| 1 | Registry multisig | Single admin key (the auth NFT still identifies the registry) |
| 2 | `deposit` validator | Native-script tUSD-D policy signed by Bank C |
| 3 | Simulators | The demo calls the API directly with an API key |
| 4 | B/L lookup endpoint | Shown on a slide; Bank B's check uses the bill number from the request |
| 5 | Mode A screens | Mode A driven by script; the redeemer and its tests stay |
| 6 | Separate bank console app | Bank pages inside the web app that call the bank node directly, stated as a demo limit |

**Never cut:**
- The title minted into the contract.
- The pledge lock, with the transfer the node rejects.
- `Enforce`.
- The Midnight claim, with the second financing refused.
- A claim-only loan refusing a second bank while Cardano shows the title Active.
- The saga's compensation rule and automatic claim renewal.
- The atomic swap paying the lender first.
- The Mode A redeemer with the exporter's signature.
- The AI check, with the rules deciding.
- The public verify page.
- The licence, README and video.

## 5. Demo script (2–4 minutes)

| Time | Screen | What is shown |
| --- | --- | --- |
| 0:00 | Title slide | One cargo, many loans: the double-financing problem in one sentence |
| 0:15 | Carrier portal (issued through the simulator's API call) | A bill of lading is issued; one title token is minted into the contract; explorer link |
| 0:35 | Exporter portal | Four documents uploaded. The AI check flags one discrepancy with its source quote; it is fixed, the check passes, and the report is signed |
| 1:00 | Bank A console | Due diligence: live chain status, bill number matches the carrier's commitment, report signature valid, "not financed" from Midnight. Approve: the saga stepper shows the Midnight claim, then the Cardano pledge. The title shows "Pledged", with no lender named |
| 1:35 | Bank B console | The exporter asks Bank B for invoice finance on the same shipment: "Already financed by a member bank", with no name |
| 1:50 | Exporter portal | Tries to transfer the title to Bank B: the Cardano node rejects the transaction, and its error is shown |
| 2:00 | Bank B console (second shipment, seeded) | Bank A booked a traditional loan on another shipment from its own loan system: claim only, no pledge. Bank B is offered that title: Cardano shows it **Active, not pledged**, yet Midnight says "Already financed by a member bank". Only Midnight can catch this |
| 2:15 | Importer portal + Lace | Atomic swap: one transaction pays 35,000 tUSD-D to Bank A's one-time key and 15,000 to the exporter, and moves the title |
| 2:40 | Verify page, then Bank A console | Holder = importer, history with explorer links. In Bank A's own console: loan repaid, claim released |
| 2:55 | Closing slide | What each chain reveals; Mode A and enforcement on default; who pays; the pilot lane |

## 6. Definition of done

| Component | Done when |
| --- | --- |
| Validator | Every redeemer has positive and negative tests; loophole tests pass; deployed hash recorded |
| Compact contract | Simulator tests for each circuit; deployed; address and compiled output recorded |
| API endpoint | zod schema, RBAC check, problem-details errors, OpenAPI entry, test; idempotency if it builds or submits a transaction |
| Bank node action | Saga state persisted; signing policy test; audit log entry |
| Screen | Loading, empty and error states; privacy labels; works with the keyboard |
| Whole system | `pnpm run setup` works on a clean machine; the demo script runs end to end on the test networks |

## 7. Submission checklist

From the UniHack 2026 rules and the workshop guidance:

- [ ] Uses Cardano and Midnight in a meaningful way (hybrid apps are favoured)
- [ ] Public submission repository `CoinCeylon/ClearShade` with the Apache 2.0 licence and the full commit history pushed from `JaninduRSD/BlockChainHack` (merge, never squash)
- [ ] Basic documentation: README, setup guide, design, adoption brief
- [ ] Short video demo, 2–4 minutes
- [ ] Documentation or demo explains who the product is for, how it is sustained, and where blockchain and privacy add value
- [ ] Working testnet demo with explorer links to real transactions in the README
- [ ] No seed phrases, private keys or API keys in the repository
- [ ] Submitted before 14 December 2026, 12:00 noon

## 8. Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Midnight tooling or network problems | Medium | High | Start on day one; follow the official examples pinned to the same versions; local network fallback |
| Tutorials written for older tooling (Midnight.js 5, Compact 0.36, Mesh 2) | High | Medium | Use only the pinned versions in DESIGN.md §15.1 and the `midnight-examples` repository |
| Compact does not run natively on Windows | Certain | Low | WSL 2 or the dev container from day one |
| Midnight Preview is reset or unstable (it was relaunched on 7 November) | Low | High | Deploy script recreates everything; local network fallback; backup video |
| Validator bugs found late | Medium | High | Tests first; go/no-go on Thursday; validators frozen there |
| A validator change after the freeze breaks the demo and its links | Medium | High | Changes after Thursday need team agreement; README links recorded only after Saturday's final run |
| Proof generation is slow during the demo | Medium | Medium | Pre-warm the proof server; record a backup video |
| Testnet faucet limits | Medium | Medium | Fund every wallet on Wednesday; keep a reserve wallet |
| Scope too large | High | High | Stretch goals separated out; cut list with a fixed order; feature freeze Saturday 20:00 |
| Team member unavailable | Medium | Medium | Streams can merge; this plan and the design are the handover |
