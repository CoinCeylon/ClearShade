# @clearshade/bank-node

The service each bank runs for itself: its own database, its own keys and its own Midnight wallet.
Loan data lives here and never on the platform, and the bank's one-time pledge keys are derived
here. One image, three configurations: Bank A (Colombo, lender) on port 4101, Bank B (Colombo) on
4102, Bank C (Hamburg, the importer's bank) on 4103.

Design: [DESIGN §9](../../docs/DESIGN.md#9-bank-node), [§4.3](../../docs/DESIGN.md#43-data-ownership),
[§6.3](../../docs/DESIGN.md#63-private-state-and-witnesses-per-bank-in-the-bank-node) and
[§12.2](../../docs/DESIGN.md#122-keys).

This package is the base (#30): configuration, database, key manager, Midnight client, platform
client, officer sign-in and health. The financing saga and the signing policy (#31), the console's
endpoints, roles and CSRF (#39) and reconciliation (#40) are built on it.

## Run one bank

Everything below is for Bank A; use `b` and `c` for the others. Test networks only.

```sh
cp apps/bank-node/.env.example apps/bank-node/.env.bank-a     # then fill it in; the file is git-ignored
pnpm infra:up                                                  # PostgreSQL, proof server, Midnight node and indexer
pnpm --filter @clearshade/bank-node keys:init --bank a         # the root of the one-time keys; never overwrites
pnpm --filter @clearshade/bank-node db:migrate --bank a        # creates the tables in bank_a
pnpm --filter @clearshade/bank-node seed --bank a              # one officer; the password is printed once
pnpm --filter @clearshade/bank-node dev:a                      # http://bank-a.localhost:4101
```

The node also needs the bank's Midnight wallet seed and member secret
([SETUP §5](../../docs/SETUP.md#5-midnight-preview-wallets-11) and
[§8](../../docs/SETUP.md#8-the-financing-registry-on-the-local-midnight-network-12)), the
consortium's pepper, its platform API key, and a deployed registry (`MIDNIGHT_DEPLOYMENT`).

If a variable is missing or wrong, the node prints the variable's name and what it must be and
exits with status 1. If a secret file is missing, is readable by other users or has the wrong
shape, it prints the file's path and exits with status 1. It never prints a value.

| Address | What it is |
| --- | --- |
| `GET /healthz` | The process is up. Checks nothing else |
| `GET /readyz` | 200 when the bank's database, the platform API, Koios, the proof server and the Midnight indexer answer and the wallet is synced; 503 naming the ones that do not. A 200 also reports the wallet's DUST and warns when it is low |
| `GET /api/config` | The bank's name, theme and roles, for the console. Public |
| `POST /api/auth/sign-in`, `POST /api/auth/sign-out`, `GET /api/me` | Officer sign-in and the current session |

The wallet syncs in the background: minutes on a first start, seconds after. Until it has, `/readyz`
answers 503 naming `midnightWallet`; the node already serves the console and reads claims.

## Configuration

`src/config.ts` is the list of every variable, as a zod schema, and `.env.example` in this folder
lists each one with what it is for (a test fails until a new variable is there). Three points
differ from what issue #30 first named:

- Cardano is read through **Koios** (`KOIOS_URL`), as the design and the platform API do. There is
  no Blockfrost variable.
- The console's look is `BANK_THEME` and `BANK_ROLES`, as the console host (#36) reads them.
- `SECRETS_DIR` names the folder; the file names inside it are fixed (below).

## Keys and secrets

| File in `SECRETS_DIR` (`.keys/<bank>/`) | What it is | Made by |
| --- | --- | --- |
| `midnight-wallet.seed` | The Midnight wallet's seed | `pnpm midnight:wallet new --party <bank>` |
| `member-secret.hex` | The Midnight member secret | `pnpm midnight:member gen --party <bank>` |
| `pepper.hex` | The consortium's shared pepper for shipment keys | Given to each member bank |
| `one-time-root.seed` | The root of the one-time pledge keys | `keys:init` |

Each is 32 bytes as hexadecimal and must be readable by its owner only (`chmod 600`); the node
checks both at start-up. The platform API key, the private-state password and, for Bank C only,
the Cardano member key have their own paths in the configuration.

**One-time keys.** A pledge is held by a key used once. Key number `i` is the payment key at
`m/1852'/1815'/i'/0/0` under the root. The account level is hardened, so no extended public key
exists that could link two of a bank's loans. The database stores the path and the key hash, never
a key; the private key is derived in memory for one signature and dropped. Every allocation and
every signature writes a row to the audit log. `one-time-root.seed` is never overwritten: every key
the bank has used derives from it, so back it up with the bank's other keys.

**Nothing leaves.** No response, log line, error or audit row holds a seed, a private key, the
member secret, the pepper, a claim secret or a nonce. The key manager has no method that returns
one. As a net under that rule, every log line and every response body is checked against the
secrets the process holds before it goes out, and a test drives the node through its routes and
its error paths and searches everything it sent and wrote.

**What the platform is sent.** A one-time key hash, a claim commitment, a report hash, a date, a
witness, a reason code. The platform client has no method that takes a loan amount, a client
reference or terms, and its request bodies are strict, so a field that is not listed cannot be sent.

## The proof server

The proof server receives the private inputs of every Midnight proof: the bank's member secret,
its claim secrets and the shipment key. **It must run beside the bank node, on a network the bank
controls.** A bank never uses a proof server run by the platform, by another bank or by a public
provider.

`PROOF_SERVER_URL` is this machine by default (`http://127.0.0.1:6300`). For a node in a container,
`PROOF_SERVER_ALLOWED_HOSTS` lists the proof server's host names on the bank's private network. It
is empty by default, takes only names with no dot and private addresses, and the node refuses a
public address in every case.

## The database

`src/db/schema.ts` is the schema; `drizzle/` holds the migrations. Each bank has its own database
and role (`bank_a`, `bank_b`, `bank_c`), and no role can reach another bank's database.

The audit log is append-only. A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on it for every
role, the superuser included, and the role that runs the node has no right to do any of the three.
The role that owns the table could still drop the trigger: in production the node runs as a role
that does not own its tables, and the log is also shipped to a store the bank's operators cannot
change.

After a change to the schema: `pnpm --filter @clearshade/bank-node db:generate`, then commit the
new file in `drizzle/`.

## Officer sign-in

Passwords are stored as argon2id hashes and nothing else; the database refuses any other form.
A session is a random token in a cookie that is `HttpOnly`, `SameSite=Strict` and host-only, with
one name per bank (`cs_bank_a_session`); in production it is also `Secure` and carries the
`__Host-` prefix. The database keeps a keyed hash of the token, never the token. Sign-in answers
an unknown email exactly as it answers a wrong password and does the same work for both, and it
is limited to 5 attempts per email in 15 minutes and 30 per address in 5 minutes.

Open each console on its own host name (`http://bank-a.localhost:4101`), never on plain
`localhost`: browsers do not keep cookies apart by port.

Roles on routes and the CSRF check come with #39. Until then the only routes that change anything
are sign-in and sign-out.

## Tests

```sh
pnpm --filter @clearshade/bank-node test
```

Nothing real is contacted: the platform is a fake server, the Midnight wallet a fake over the
contract simulator, and the readiness checks are passed in. The tests that need PostgreSQL (the
audit log, key allocation, sign-in, the search for secrets) run when `DATABASE_URL` names a server
they may create databases on; each test file makes and drops its own. Without it they are skipped,
and on CI that is a failure:

```sh
docker run -d --name bank-node-test-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:16.16
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm --filter @clearshade/bank-node test
docker rm -f bank-node-test-pg
```

`src/midnight/sdk.ts`, the few lines that open the real wallet, is the one file these tests do not
run: it needs a node, an indexer and a proof server. The integration tests of `packages/midnight`
run the same calls against the local network.

## Demo limits

- Claim secrets and nonces are kept in the bank's database, and the wallet seed, the member secret
  and the one-time key root are files on disk. In production they belong under a KMS or a hardware
  security module, and the node asks it to sign.
- Each bank keeps its own Midnight private-state directory (`PRIVATE_STATE_DIR`). Back it up with
  the bank's database: without both, the bank cannot prove that a claim is its own, and so cannot
  release it.
- The sign-in limit is kept in memory, per process. It is enough for one node per bank; several
  nodes behind a balancer need a shared store.
