# @clearshade/cardano

The Cardano side of ClearShade off the chain: the blueprint and deployment check, the datum and
redeemer codecs, slot and time conversion, and one transaction builder for every redeemer of the
title validator and the tUSD-D policy. Cardano Preprod only.

The rules themselves are the Aiken validators in [`contracts/cardano`](../../contracts/cardano);
what is tested there is listed in [`COVERAGE.md`](../../contracts/cardano/COVERAGE.md). The design
is in [`docs/DESIGN.md`](../../docs/DESIGN.md).

## Entry points

| Import                                     | What it holds                                                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `@clearshade/cardano`                      | Everything below except the demo: blueprint, deployment check, codecs, time, chain reads, builders.         |
| `@clearshade/cardano/codecs`               | Codecs, asset names and time only. No Node module and no Mesh, so the web app and custody can import it.    |
| `@clearshade/cardano/refused-transfer-demo` | The transaction a node is meant to refuse (a transfer of a pledged title). Needs `demoMode: true` to build. |

## Builders

Each builder takes a `BuildContext` (network, a chain reader, the deployed contracts, the fee
sponsor's address, inputs and collateral, and the chain's tip slot) and returns an unsigned
transaction with what it expects of it: the title input, the next datum, the keys that must sign,
the validity range and the execution units.

| Builder               | Redeemer                         | Signed by                                              |
| --------------------- | -------------------------------- | ------------------------------------------------------ |
| `buildIssue`          | mint `Issue`                     | the carrier                                            |
| `buildTransfer`       | `Transfer`                       | the holder                                             |
| `buildPledge`         | `Pledge`                         | the holder and the lender                              |
| `buildReleasePledge`  | `ReleasePledge`                  | the lender                                             |
| `buildEnforce`        | `Enforce`                        | the lender                                             |
| `buildList`           | `List`                           | the holder, and the lender if the title is pledged     |
| `buildBuy`            | `Buy`                            | the buyer, who also pays the fee                       |
| `buildCancelListing`  | `CancelListing`                  | the holder, or the lender, or nobody after the expiry  |
| `buildConfirmRelease` | `ConfirmRelease`                 | the buyer's bank, the holder, the lender if pledged    |
| `buildSurrender`      | `Surrender` and mint `Retire`    | the holder and the carrier                             |
| `buildDepositMint`    | tUSD-D mint (the redeemer is ignored) | a bank of the registry                            |
| `buildDepositBurn`    | tUSD-D burn (the redeemer is ignored) | the one-time key whose output holds the tUSD-D   |

No builder signs and no builder submits. Before it returns, a builder

1. refuses a state the validator would refuse, with a typed error that names the reason;
2. has the scripts evaluated (by Mesh on this machine for Preprod, or by the evaluator in the
   context) and puts the measured units in the redeemers, with no margin added;
3. reads its own transaction back from the bytes and checks its shape: the inputs, the one title
   output with its exact datum, the mint, the required signers, the validity range, the collateral.

The fee sponsor pays the fee and the collateral and gets all change. Its key is not among the
body's required signers, which are exactly the keys the validator checks.

### Validity ranges

A range runs from the tip slot the caller read to a slot at most 36 hours ahead. `invalid_before`
is the first valid slot and `invalid_hereafter` is the first slot that is no longer valid.

| Purpose        | Length unless the context says otherwise                                    |
| -------------- | --------------------------------------------------------------------------- |
| Pledge         | 10 minutes exactly; the context cannot change it                             |
| ConfirmRelease | 2 hours, cut to end before the listing's `expires_at`                        |
| List, Buy      | 30 minutes, cut to end before the listing's `expires_at`                     |
| Enforce        | 30 minutes, starting at the first slot at or after `enforceable_after`       |
| CancelListing  | 30 minutes; by expiry, starting at the first slot after `expires_at`         |
| every other    | 30 minutes                                                                  |

`ctx.validityWindows` sets another length per purpose (not Pledge's). A caller whose signer accepts only a
shorter range (custody signs nothing that is valid after its intent ends, 15 minutes after the
approval) passes that length there.

## Datum and redeemer bytes

Every datum and redeemer goes through `toCbor` in `src/plutus-cbor.ts`, never through Mesh's own
serialiser. Its output is the ledger's `serialiseData`, the same bytes as Aiken's
`cbor.serialise`; `test/golden.test.ts` holds 26 values equal to the constants compiled from
`contracts/cardano/lib/clearshade/golden.ak`. There is one encoding per value:

- a constructor with index 0 to 6 has tag 121 to 127, index 7 to 127 has tag 1280 to 1400, and any
  other has tag 102 with a two-element array;
- the fields of a constructor, and a list, are an indefinite-length array (`9f` … `ff`) when there
  is at least one element and the empty definite array `80` when there is none, so a constructor
  without fields is `d87980`;
- a map is definite-length, with its entries in the order they were given;
- an integer has the shortest head that holds it; beyond 64 bits it is a big number (tag 2 or 3)
  with the shortest byte string;
- a byte string of up to 64 bytes is one definite string; a longer one is an indefinite string of
  64-byte chunks.

A title datum has no map and no byte string over 32 bytes, so its bytes are fixed by the first,
second and fourth rule. Inline datums are written to the output as given (tag 24 around these
bytes); the final-shape check compares the bytes read back from the transaction with them.

## Execution units

Measured on this machine by running each transaction through the compiled validators, in the life
cycles of `test/life-cycles.test.ts`, where every step is built from the outputs of the step
before. The shares are of the limit for one transaction in the protocol parameters built into Mesh
1.9.2 (16,500,000 units of memory and 10,000,000,000 steps), with its cost models. Preprod's
current parameters were not read for this table. The numbers are what the scripts used, and the
redeemers carry exactly these: Mesh 1.9.2 adds no margin. A node whose cost models count more
than Mesh's would refuse such a transaction; passing an evaluator that asks the node
(`ctx.evaluator`) removes that dependence.

| Purpose | Memory | Steps | Memory share | Steps share |
| --- | --- | --- | --- | --- |
| Issue | 252,195 | 85,378,473 | 1.53 % | 0.85 % |
| Pledge | 250,299 | 93,522,173 | 1.52 % | 0.94 % |
| ReleasePledge | 208,949 | 78,208,810 | 1.27 % | 0.78 % |
| Transfer | 211,192 | 80,018,490 | 1.28 % | 0.80 % |
| List (pledged, atomic swap) | 304,927 | 112,784,868 | 1.85 % | 1.13 % |
| tUSD-D mint | 133,034 | 39,205,164 | 0.81 % | 0.39 % |
| Buy (pledged) | 351,312 | 135,704,804 | 2.13 % | 1.36 % |
| tUSD-D burn in place | 26,765 | 7,779,764 | 0.16 % | 0.08 % |
| List (bank-confirmed) | 378,172 | 130,783,996 | 2.29 % | 1.31 % |
| CancelListing | 220,220 | 81,601,481 | 1.33 % | 0.82 % |
| ConfirmRelease | 356,530 | 122,375,472 | 2.16 % | 1.22 % |
| Enforce | 222,313 | 83,224,965 | 1.35 % | 0.83 % |
| Surrender | 142,338 | 46,970,958 | 0.86 % | 0.47 % |

Surrender is the spend and the burn together. A test compares this table with what the life
cycles measure, so a change to a validator or a builder that moves a number fails until the row
is measured again.

## Tests

`pnpm --filter @clearshade/cardano test` runs everything offline against an in-memory chain that
holds the compiled scripts. Nothing is signed with a real key and nothing is sent anywhere.

- `test/golden.test.ts`, `test/codecs.test.ts`: the bytes, against Aiken's.
- `test/builders-*.test.ts`: each builder's transaction, read back, and each builder's refusals.
- `test/validator-refusals.test.ts`: transactions put together by hand that the validator itself
  refuses, each beside an accepted one that differs in one thing.
- `test/life-cycles.test.ts`: five whole life cycles of a title.

`pnpm --filter @clearshade/cardano test:devnet` and `test:preprod` run the flow in `integration/`
against a chain. They need a deployment and funded test keys, and are never part of `pnpm test`.

`pnpm cardano:smoke --network preprod [--flow issue|pledge|sale|bank-sale|enforce|surrender|all] [--resume]`
is the opt-in smoke run a person starts once the title is deployed: the same five life cycles with
real transactions, built by these builders alone, with an explorer link for each step
([`docs/SETUP.md`](../../docs/SETUP.md), section 11). The carrier, the fee sponsor and the member
bank sign with their own test keys; the importer is the deployer's wallet, and the exporter and the
lender are accounts 1 and 2 of the deployer's mnemonic, so no key is generated for it.
