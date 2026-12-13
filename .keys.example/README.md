# `.keys.example`: what goes in `.keys/`

`.keys/` holds every key, seed and password the system reads from a file. Git ignores it, and it must never be committed, pasted in a chat or posted anywhere public.

This folder is a map of it: the same folders and file names, with a line in each file that says what goes there and where it comes from. **Nothing here is a real key.** A node or script that is pointed at one of these placeholder files refuses it and names the file.

The full walk-through is [docs/RUN.md](../docs/RUN.md), step 3.

## Where each file comes from

There are three sources. Mixing them up is the most common setup mistake.

| Source | Files | Why |
| --- | --- | --- |
| **The team bundle** (ask the team lead, sent privately) | Everything under `bank-a/`, `bank-b/`, `bank-c/` except `platform-api-key`; everything under `consortium/`; everything under `preprod/` | The contracts on Cardano Preprod and Midnight Preview were deployed with these keys. The Midnight registry has exactly three member banks, and the Cardano registry has exactly three admins. A key you make yourself is not a member and is refused |
| **You make it on your machine** | `checker/checker-ed25519.seed` (`pnpm checker:key`) | It belongs to your own platform. Each bank env file is given its public half |
| **Your platform prints it once** | `bank-a/platform-api-key`, `bank-b/platform-api-key`, `bank-c/platform-api-key` | `pnpm --filter @clearshade/api db:seed` prints one key per bank, once. A key from another person's database is refused by yours |

From a team bundle, **do not copy** the other person's `.env`, their `platform-api-key` files, their `checker/` folder, their `platform/` folder or any `officer-seed.txt`. Those belong to their own databases and do not work with yours.

## The files

| File | What it is | Read by |
| --- | --- | --- |
| `bank-x/midnight-wallet.seed` | The bank's Midnight wallet seed. The wallet holds tNIGHT and pays fees in DUST | Bank node |
| `bank-x/member-secret.hex` | The bank's secret in the Midnight financing registry. It must be the one registered at deploy time | Bank node |
| `bank-x/pepper.hex` | The consortium pepper, the same in all three banks. Shipment keys are computed with it | Bank node |
| `bank-x/one-time-root.seed` | The root of the bank's one-time Cardano pledge keys | Bank node |
| `bank-x/private-state-password` | Encrypts the bank's Midnight private state (`.data/bank-x/midnight-private-state/`) | Bank node |
| `bank-x/platform-api-key` | The bank's API key for your platform (`cs_test_…`) | Bank node |
| `bank-x/peer-secrets.json` | The other banks and a secret shared with each, for bank-confirmed (Mode A) sales. Optional | Bank node |
| `checker/checker-ed25519.seed` | Signs AI check reports. The same line goes into `.env` as `CHECKER_ED25519_SECRET` | `pnpm checker:key`; the worker reads the `.env` copy |
| `consortium/*` | The consortium's Midnight wallet and admin secret, the pepper, the member list and the audit tags | Only to add or remove a bank, or audit a claim |
| `preprod/fee-sponsor.json` | The Cardano wallet that pays every fee. Needs tADA | API, worker, scripts |
| `preprod/admin-1.json`, `admin-2.json`, `admin-3.json` | The registry admins. Two of three sign a registry update | `pnpm registry:update` |
| `preprod/bank-c-member.json` | Bank C's Cardano member key | Bank C's node |
| `preprod/deployer.json`, `preprod/carrier.json` | The contract deployer and an early test carrier | Not needed to run the demo |

Scripts and nodes also write a few files into `.keys/` themselves, such as `wallet-state/` folders (a cache of a Midnight sync). Leave them.

## File rules

- One value per file, on one line, with no quotes and no spaces around it.
- On macOS and Linux, make each file readable by you only: `chmod 600 .keys/*/*`. A bank node refuses a secret file that other users can read.
- Back up `.keys/` together with `.data/` (the Midnight private state) in a safe place. Without them a bank cannot prove its claims.
