# Simulators

Two demo tools that stand for systems outside ClearShade (issue #44):

| Folder | What it stands for | How it talks |
| --- | --- | --- |
| `carrier/` | A carrier's back-office system, which issues titles for its bills of lading | The platform's public API, with the carrier's own API key |
| `bank-core/` | A bank's core banking system, which pays loans out and books repayments | Called by that bank's own node. It never calls anything |

They are for the demo and for development. Test networks only; every bill, name and container
number is fictional. Neither is part of a production configuration.

**No amount ever goes to the platform.** The carrier simulator sends a bill and its PDF, and the
bill has no field for an amount, a price or a loan. Loan amounts and client references travel only
from a bank's node to that bank's own core stub, and the stub has no way to call the platform.
`carrier/test/no-amounts.test.ts` checks both.

## Set up

```sh
cp simulators/.env.example simulators/.env
```

Then fill in `simulators/.env` (git ignores it; never commit it):

| Setting | What to put |
| --- | --- |
| `SIM_API_URL` | The platform API, `http://localhost:4000` locally |
| `SIM_CARRIER_API_KEY` | The carrier's key. `pnpm --filter @clearshade/api db:seed` prints it once: `API key demo-ocean-line/carrier-simulator: created, shown once: cs_test_…` |
| `CARDANO_EXPLORER_URL` | `https://preprod.cardanoscan.io` |
| `SIM_HOLDER_ORGANISATION_ID` | The exporter's organisation ID on this platform: `organisation.id` in the exporter's `GET /v1/auth/session` |
| `BANK_CORE_TOKEN_BANK_A`, `_B`, `_C` | One random token for each bank's stub, 24 characters or more. The same value is given to that bank's node, and to nothing else |

The API key is sent in one header, `Authorization: Bearer cs_test_…`, and is never printed.

## The carrier simulator

```sh
pnpm sim:carrier -- --bill CS-DOL-000123             # issue one bill
pnpm sim:carrier -- --all                            # issue every bill in carrier/bills.json
pnpm sim:carrier -- --bill CS-DOL-000123 --dry-run   # check the bill and print the request; send nothing
```

What it does for each bill:

1. Checks the bill against `TitleIssueRequest` of `@clearshade/shared`. Every bill in
   `carrier/bills.json` is checked at start, so a change of the platform's schema shows at once.
2. Sends `POST /v1/titles` as `multipart/form-data`: `data` (the bill as JSON) and `document` (its
   PDF), with `Idempotency-Key: sim-carrier-<blNumber>-v1`.
3. Asks `GET /v1/transactions/{id}` every 5 seconds until the transaction is `confirmed`, `failed`
   or `expired`, for at most 5 minutes, and says each status once.

Expected output:

```text
CS-DOL-000123: sending to the platform…
CS-DOL-000123: title 5e5e…5e5e
CS-DOL-000123: transaction 7a7a…7a7a
CS-DOL-000123: submitted, waiting for confirmations
CS-DOL-000123: confirmed
CS-DOL-000123: issued. https://preprod.cardanoscan.io/transaction/7a7a…7a7a
```

**Run it again and nothing new is issued.** The idempotency key is the same for every run of one
bill, so the platform answers with the first title and the simulator prints the same title ID.

| Exit code | Meaning |
| --- | --- |
| 0 | Every bill was confirmed (or, with `--dry-run`, is valid) |
| 1 | A setting or a bill is wrong, the platform refused, or the transaction failed or expired. One line says which; never a stack trace, never the key |
| 2 | The transaction was still on its way after 5 minutes (waiting for an approval, a signature or confirmations). Not a failure: run the same command again to keep watching |

**If the platform answers 403 "A signed-in carrier user issues a title".** The platform signs a
title's Issue transaction with the carrier's custody key only for an approval a person gave, so
`POST /v1/titles` does not take a system's API key on its own today
(`apps/api/src/routes/v1/titles.ts`). The simulator prints the platform's answer as it is and stops
with exit code 1. Until the platform has an approval step for a system's request, issue the title
from the carrier portal; the simulator's request is otherwise the one the portal sends.

### The bills and their PDFs

`carrier/bills.json` holds the bills; `carrier/pdfs/` holds one PDF for each. The PDF of
`CS-DOL-000123` is the bill of lading of the AI check's fixtures (#41), byte for byte
(`apps/worker/fixtures/pdf/bill-of-lading.pdf`, which is committed too): the title is issued with
this file's hash in its document commitment, so the same file uploaded for the AI check passes
rule R11. A test compares the two files. To make the PDFs again after the fixtures change:

```sh
pnpm --filter @clearshade/worker fixtures
pnpm --filter @clearshade/sim-carrier gen:pdfs
```

### Fallback: curl

If the simulator cannot be run on the day (BUILD-PLAN cut list, item 3), the same request by hand:

```sh
set -a; . simulators/.env; set +a
pnpm --filter @clearshade/shared build
pnpm --silent --filter @clearshade/sim-carrier start -- --bill CS-DOL-000123 --print-data > /tmp/CS-DOL-000123.json

curl -X POST "$SIM_API_URL/v1/titles" \
  -H "Authorization: Bearer $SIM_CARRIER_API_KEY" \
  -H "Idempotency-Key: demo-CS-DOL-000123" \
  -F "data=</tmp/CS-DOL-000123.json" \
  -F "document=@simulators/carrier/pdfs/CS-DOL-000123.pdf;type=application/pdf"
```

`data=<file` sends the JSON as a plain form field, which is how the platform reads it; `data=@file`
would send it as a file and be refused. The answer is `{ "titleId", "transactionId", "txHash" }`;
follow it with:

```sh
curl -H "Authorization: Bearer $SIM_CARRIER_API_KEY" "$SIM_API_URL/v1/transactions/<transactionId>"
```

## The core-banking stub

One process for each bank, on this machine only (`127.0.0.1`):

```sh
pnpm sim:bank -- --bank bank-a --port 4201
pnpm sim:bank -- --bank bank-b --port 4202
pnpm sim:bank -- --bank bank-c --port 4203
```

`--port` may be left out (4201, 4202 and 4203 are the defaults). `--persist` keeps the ledger in
`bank-core/data/<bank>.json` (git ignores it) between runs; without it the ledger is in memory.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /core/disbursements` | `{ loanId, amountMinor, currency, clientRef, valueDate }` | `{ coreRef: "DISB-…", status: "booked" }` |
| `POST /core/repayments` | `{ loanId, amountMinor, currency, source: "tusd-d" \| "mode-a" }` | `{ coreRef: "REPAY-…", status: "booked" }` |
| `GET /core/ledger` | | `{ bank, entries }`: the bank's own records, for the demo |

- Every route needs `Authorization: Bearer <that bank's token>`; without it, or with another
  bank's, the answer is 401. The token is compared in constant time.
- A loan is booked once for each kind of notice: the same notice again gets the first booking
  back, and a different notice for the same loan gets 409.
- One line is logged for each booking: the kind, the core reference and the loan's ID. Never the
  client reference, and never the amount.
- The schemas are in `packages/shared/src/core-banking.ts`, for the bank node and the stub alike.
  Amounts are whole minor units (cents).

Expected output:

```text
bank-a: core-banking stub on http://127.0.0.1:4201 (ledger at /core/ledger)
bank-a: booked disbursement DISB-BANKA-000001 for loan 0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a
```

To look at a bank's records:

```sh
set -a; . simulators/.env; set +a
curl -H "Authorization: Bearer $BANK_CORE_TOKEN_BANK_A" http://127.0.0.1:4201/core/ledger
```

## The webhook receiver

A sample receiver for the signed webhooks an organisation registers on the platform. It checks the
signature, prints each new event as one JSON line, and accepts a repeat without printing it again.

```sh
WEBHOOK_SECRET=whsec_… pnpm sim:webhook
```

`WEBHOOK_PORT` defaults to 4400. Register `http://127.0.0.1:4400/` while the API is in demo mode.
The secret is the `whsec_` value the API showed once.

## Tests

```sh
pnpm --filter @clearshade/sim-carrier --filter @clearshade/sim-bank-core test
```

The tests use a `fetch` of their own and `fastify.inject`: nothing is sent to a network.
