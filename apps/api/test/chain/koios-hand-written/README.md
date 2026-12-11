# Hand-written Koios answers

These files were **written by hand**. They are **not** answers that Koios sent, and no request to
Koios was made to produce them.

They follow the shape of Koios's published REST interface as the reader's author understood it,
with only the fields the reader uses plus a few it must ignore. They show that the reader parses
that shape, pages, retries and refuses what it cannot read. By themselves they do not show that
Koios sends that shape.

The reader (`src/chain/koios.ts`) was run once against Preprod, by hand, on 11 December 2026: each
of the five reads below, on the deployed title validator. The field names held. One fault was
found and corrected: `tx_info` sends an inline datum as `{ "bytes": null, "value": … }` unless the
request sets `_bytecode: true`. Paging past 1,000 rows and the retries were not seen in that run.

Every value is made up: the hashes are repeated bytes, the datums are the CBOR of fixed test datums
made with the codecs of `@clearshade/cardano`, and the address is the registry address of
`deployments/preprod.json`, used here only as a well-formed test address.

| File                     | Stands for the answer of                                                   |
| ------------------------ | -------------------------------------------------------------------------- |
| `tip.json`               | `GET /tip`                                                                 |
| `policy_asset_list.json` | `GET /policy_asset_list?_asset_policy=…`                                   |
| `address_utxos.json`     | `POST /address_utxos` with `_extended: true`                               |
| `asset_txs.json`         | `GET /asset_txs?_asset_policy=…&_asset_name=…&_history=true`               |
| `tx_info.json`           | `POST /tx_info` for one transaction (an unknown one answers an empty list) |
