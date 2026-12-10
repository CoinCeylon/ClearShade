# contracts/cardano

The Aiken project for the `registry`, `deposit` and `title` validators (DESIGN §5). It is not an npm workspace package.

- Aiken **1.1.24**, stdlib **4.0.0**, Plutus V3, inline datums only (pinned in `aiken.toml`; `aiken.lock` is committed).
- `aiken-lang/fuzz` **3.0.0** is a second dependency, used by the property tests only. No validator imports it, so it is not in `plutus.json`.
- `plutus.json` is committed. CI rebuilds it and fails if it differs, so always rebuild with the exact command below before committing.

## Commands

```sh
aiken fmt          # format (CI runs aiken fmt --check)
aiken check        # type-check and run every test; each property test runs on 100 random samples
aiken build        # writes plutus.json; use exactly this, with no trace-level flags

./check-named-tests.sh             # the 22 named loophole tests each exist exactly once (CI runs it)
./check-properties.sh [n] [seed]   # the property tests on n samples each (default 1000, seed 61)
```

A different trace level changes `plutus.json` and every script hash.

## Layout

| Path | Contents |
| --- | --- |
| `lib/clearshade/types.ak` | Datums: `RegistryDatum`, `TitleDatum`, `TitleStatus`, `Pledge`, `SaleTerms`, `Settlement`, with the constructor-index table |
| `lib/clearshade/redeemers.ak` | `RegistryMint`, `RegistryAction`, `TitleMint`, `TitleAction` (separate module: the redeemer `Pledge` would clash with the record `Pledge`) |
| `lib/clearshade/utils.ak` | Shared helpers: `find_registry`, `signed_by`, validity-range checks, value and address checks |
| `lib/clearshade/fixtures.ak` | Made-up test values reused by every test and by the golden CBOR tests (#24) |
| `lib/clearshade/golden.ak` | The CBOR of every datum and redeemer as constants, each asserted by a `golden_*_bytes` test; `packages/cardano/test/golden.test.ts` reads the same constants and holds the TypeScript codecs to them (#24) |
| `lib/clearshade/<name>_rules.ak` | Validator logic as pure `Bool` functions (from #8 on) |
| `lib/clearshade/testkit.ak` | Baseline valid `title` transactions and one-change modifiers for the tests (from #20 on) |
| `lib/clearshade/tests/` | The tests of the rules, one module per validator or handler; `loopholes.ak` holds the 22 named loophole tests of DESIGN §5.7 and `signers.ak` the signer matrix |
| `lib/clearshade/fuzzers.ak` | Generators for the property tests: random datums, redeemers, signer sets, validity ranges and output changes, and `scenario`, which turns a sample into a testkit transaction |
| `lib/clearshade/tests/properties.ak` | The property tests (#61): the immutable fields never change, a pledge disappears only through the four allowed redeemers, valid spends are accepted, a tampered output or a missing signer is refused |
| `named-tests.txt`, `check-named-tests.sh` | The 22 names, and the check (run by CI) that each exists exactly once |
| `check-properties.sh` | The property tests on more samples than the default, with a fixed seed, for a person to run before a deployment |
| `COVERAGE.md` | What each named test proves, the threat it answers, how it was mutation-checked, the signer matrix and the cost of each happy path |
| `validators/` | Thin validator files: each handler unpacks its arguments and calls the matching rules function |

Field order and constructor order in `types.ak` and `redeemers.ak` are the on-chain data format. Never reorder them.
