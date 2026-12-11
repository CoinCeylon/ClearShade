# Hand-written Koios answers

These files were **written by hand**. They are **not** answers that Koios sent: nobody has run the
Koios reader (`src/chain/koios.ts`) against Koios, and no request to Koios was made to produce them.

They follow the shape of Koios's published REST interface as the reader's author understood it,
with only the fields the reader uses plus a few it must ignore. They show that the reader parses
that shape, pages, retries and refuses what it cannot read. They do not show that Koios sends that
shape. The first run against Preprod has to check each endpoint's field names against a real
answer and correct both the reader and these files.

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
