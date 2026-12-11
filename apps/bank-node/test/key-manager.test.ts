import { readFileSync, writeFileSync } from "node:fs";

import { pureCircuits } from "@clearshade/financing-registry/public";
import { beforeAll, expect, it } from "vitest";

import { createAudit } from "../src/audit.js";
import type { BankId } from "../src/config.js";
import { ONE_TIME_PATH, oneTimeKeyHash, txHashOf } from "../src/keys/derive.js";
import { createKeyManager, type KeyManager } from "../src/keys/key-manager.js";
import { createScrubber } from "../src/scrubber.js";
import { loadSecrets } from "../src/secrets.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { loadConfigFor, TEST_MNEMONIC, TEST_SECRETS, writeSecretFiles } from "./helpers.js";
import { buildTestTx, witnessesOf } from "./tx.js";

/** TEST VALUE: the fixed root (32 bytes of 0x01) that helpers.ts writes as one-time-root.seed. */
const ROOT = Uint8Array.from(Buffer.from(TEST_SECRETS.oneTimeRoot, "hex"));

describeWithDatabase("the key manager", () => {
  const testDatabase = useTestDatabase("keys");
  let database: TestDatabase;
  beforeAll(() => {
    database = testDatabase();
  });

  function keyManager(
    bankId: BankId = "bank-a",
    audit = createAudit(database.db, createScrubber()),
  ): KeyManager {
    const files = writeSecretFiles({ bankC: bankId === "bank-c" });
    const scrubber = createScrubber();
    const secrets = loadSecrets(loadConfigFor(files, bankId), scrubber);
    return createKeyManager({ bankId, secrets, db: database.db, audit });
  }

  const rows = async () =>
    (
      await database.pool.query<{
        account_index: number;
        derivation_path: string;
        key_hash: string;
        used_for: string;
      }>(
        "select account_index, derivation_path, key_hash, used_for from one_time_keys order by account_index",
      )
    ).rows;

  const auditRows = async (action: string) =>
    (
      await database.pool.query<{ actor: string; subject: string | null; detail: Record<string, unknown> }>(
        "select actor, subject, detail from audit_log where action = $1 order by id",
        [action],
      )
    ).rows;

  it("one_time_keys_are_unique_and_hardened", async () => {
    const keys = keyManager();

    const first = await keys.allocateOneTimeKey("pledge", null);
    const second = await keys.allocateOneTimeKey("pledge", null);

    expect(first.accountIndex).toBe(0);
    expect(second.accountIndex).toBe(1);
    expect(first.keyHash).not.toBe(second.keyHash);
    for (const key of [first, second]) expect(key.keyHash).toMatch(/^[0-9a-f]{56}$/);

    const stored = await rows();
    expect(stored.slice(0, 2)).toEqual([
      {
        account_index: 0,
        derivation_path: "m/1852'/1815'/0'/0/0",
        key_hash: first.keyHash,
        used_for: "pledge",
      },
      {
        account_index: 1,
        derivation_path: "m/1852'/1815'/1'/0/0",
        key_hash: second.keyHash,
        used_for: "pledge",
      },
    ]);
    // Hardened at the account level: the stored path says so, and derive.test.ts shows that the
    // hash is the one at that hardened path and not the one at the plain account number.
    for (const row of stored) expect(row.derivation_path).toMatch(/^m\/1852'\/1815'\/\d+'\/0\/0$/);
  });

  it("one_time_key_derivation_is_deterministic", async () => {
    const stored = await rows();
    expect(stored.length).toBeGreaterThanOrEqual(2);
    // Re-deriving from the root alone gives every stored hash again.
    for (const row of stored) {
      expect(await oneTimeKeyHash(ROOT, row.account_index)).toBe(row.key_hash);
      expect(ONE_TIME_PATH(row.account_index)).toBe(row.derivation_path);
    }
    // A node started again on the same root carries on from the next index with the same keys.
    const restarted = keyManager();
    const next = await restarted.allocateOneTimeKey("enforce_holder", null);
    expect(next.accountIndex).toBe(stored.length);
    expect(next.keyHash).toBe(await oneTimeKeyHash(ROOT, stored.length));
  });

  it("never gives two callers the same account index, even at the same moment", async () => {
    const keys = keyManager();
    const other = keyManager();
    const before = (await rows()).length;

    const allocated = await Promise.all(
      Array.from({ length: 8 }, (_unused, index) =>
        (index % 2 === 0 ? keys : other).allocateOneTimeKey("pledge", null),
      ),
    );

    const indexes = allocated.map((key) => key.accountIndex).sort((a, b) => a - b);
    expect(indexes).toEqual(Array.from({ length: 8 }, (_unused, index) => before + index));
    expect(new Set(allocated.map((key) => key.keyHash)).size).toBe(8);
  });

  it("stores a hash and a path, and no column that could hold a key", async () => {
    const columns = await database.pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'one_time_keys' order by column_name",
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "account_index",
      "created_at",
      "derivation_path",
      "id",
      "key_hash",
      "loan_id",
      "used_for",
    ]);
  });

  it("refuses a stored key that is not a hardened path and a key hash", async () => {
    const insert = (path: string, hash: string, index: number) =>
      database.pool.query(
        "insert into one_time_keys (account_index, derivation_path, key_hash, used_for) values ($1, $2, $3, 'pledge')",
        [index, path, hash],
      );
    const hash = "ab".repeat(28);
    // Not hardened at the account level.
    await expect(insert("m/1852'/1815'/900/0/0", hash, 900)).rejects.toThrow("one_time_keys_shape");
    // A path for another index.
    await expect(insert("m/1852'/1815'/901'/0/0", hash, 900)).rejects.toThrow("one_time_keys_shape");
    // 32 bytes: a public or private key, not a 28-byte hash.
    await expect(insert("m/1852'/1815'/900'/0/0", "ab".repeat(32), 900)).rejects.toThrow(
      "one_time_keys_shape",
    );
    await expect(insert("m/1852'/1815'/-1'/0/0", hash, -1)).rejects.toThrow("one_time_keys_shape");
  });

  it("records every allocation in the audit log, in the same transaction", async () => {
    const keys = keyManager();
    const key = await keys.allocateOneTimeKey("pledge", null, {
      actor: "officer-7",
      requestId: "req-12345678",
    });

    const audited = await auditRows("one_time_key.allocate");
    expect(audited.at(-1)).toEqual({
      actor: "officer-7",
      subject: key.keyHash,
      detail: { accountIndex: key.accountIndex, usedFor: "pledge", loanId: null },
    });

    // When the audit row cannot be written, the key is not allocated either.
    const before = (await rows()).length;
    const failing = keyManager("bank-a", () => Promise.reject(new Error("audit is down")));
    await expect(failing.allocateOneTimeKey("pledge", null)).rejects.toThrow("audit is down");
    expect((await rows()).length).toBe(before);
  });

  it("signs with an allocated key, and writes an audit row with the key hash and the transaction ID", async () => {
    const keys = keyManager();
    const key = await keys.allocateOneTimeKey("pledge", null);
    const tx = await buildTestTx(key.keyHash);

    const witnesses = witnessesOf(
      await keys.signWithOneTimeKey(key.accountIndex, tx, { actor: "officer-7" }),
    );

    expect(witnesses).toHaveLength(1);
    const audited = await auditRows("one_time_key.sign");
    expect(audited.at(-1)).toEqual({
      actor: "officer-7",
      subject: key.keyHash,
      detail: { accountIndex: key.accountIndex, txHash: txHashOf(tx) },
    });
  });

  it("does not sign when the audit row cannot be written", async () => {
    const key = await keyManager().allocateOneTimeKey("pledge", null);
    const tx = await buildTestTx(key.keyHash);
    const failing = keyManager("bank-a", () => Promise.reject(new Error("audit is down")));
    await expect(failing.signWithOneTimeKey(key.accountIndex, tx)).rejects.toThrow("audit is down");
  });

  it("does not sign with an account index that was never allocated", async () => {
    const keys = keyManager();
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 5000));
    const signed = (await auditRows("one_time_key.sign")).length;

    await expect(keys.signWithOneTimeKey(5000, tx)).rejects.toThrow("no one-time key was allocated");
    expect((await auditRows("one_time_key.sign")).length).toBe(signed);
  });

  it("does not sign when the stored hash is not the hash of the key at that index", async () => {
    const keys = keyManager();
    // A row that says index 7000 has the key of index 7001.
    await database.pool.query(
      "insert into one_time_keys (account_index, derivation_path, key_hash, used_for) values ($1, $2, $3, 'pledge')",
      [7000, ONE_TIME_PATH(7000), await oneTimeKeyHash(ROOT, 7001)],
    );
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 7001));
    await expect(keys.signWithOneTimeKey(7000, tx)).rejects.toThrow("does not match");
    await database.superuser.query("delete from one_time_keys where account_index = 7000");
  });

  it("cardano_member_key_only_for_bank_c", async () => {
    for (const bank of ["bank-a", "bank-b"] as const)
      expect(() => keyManager(bank).cardanoMemberKey()).toThrow("only Bank C holds a Cardano member key");

    const member = keyManager("bank-c").cardanoMemberKey();
    expect(member.keyHash).toMatch(/^[0-9a-f]{56}$/);
    // What comes back is a hash and a signer: no phrase, no key.
    expect(Object.keys(member).sort()).toEqual(["keyHash", "sign"]);
    expect(JSON.stringify(member)).not.toContain(TEST_MNEMONIC[23]);

    const tx = await buildTestTx(member.keyHash);
    const witnesses = witnessesOf(await member.sign(tx, { actor: "officer-9" }));
    expect(witnesses).toHaveLength(1);
    expect((await auditRows("cardano_member_key.sign")).at(-1)).toEqual({
      actor: "officer-9",
      subject: member.keyHash,
      detail: { txHash: txHashOf(tx) },
    });
  });

  it("does not act as Bank C for another bank, even when a member key was loaded", () => {
    // Bank C's secrets, with its member key, in a node that is configured as Bank A.
    const files = writeSecretFiles({ bankC: true });
    const secrets = loadSecrets(loadConfigFor(files, "bank-c"), createScrubber());
    const keys = createKeyManager({
      bankId: "bank-a",
      secrets,
      db: database.db,
      audit: createAudit(database.db, createScrubber()),
    });
    expect(() => keys.cardanoMemberKey()).toThrow("only Bank C holds a Cardano member key");
  });

  it("refuses to sign with a member key file whose key hash is not the hash of its key", async () => {
    const files = writeSecretFiles({ bankC: true });
    const record = JSON.parse(readFileSync(files.cardanoKeyFile, "utf8")) as { keyHash: string };
    const otherHash = await oneTimeKeyHash(ROOT, 0);
    writeFileSync(files.cardanoKeyFile, JSON.stringify({ ...record, keyHash: otherHash }), {
      mode: 0o600,
    });
    const secrets = loadSecrets(loadConfigFor(files, "bank-c"), createScrubber());
    const keys = createKeyManager({
      bankId: "bank-c",
      secrets,
      db: database.db,
      audit: createAudit(database.db, createScrubber()),
    });
    const signed = (await auditRows("cardano_member_key.sign")).length;
    const tx = await buildTestTx(otherHash);
    await expect(keys.cardanoMemberKey().sign(tx)).rejects.toThrow("key hash is not the hash of its key");
    // Refused before the audit row and before any signature.
    expect((await auditRows("cardano_member_key.sign")).length).toBe(signed);
  });

  it("gives the member secret, the pepper and the audit tag, each as a copy", () => {
    const keys = keyManager();
    const secret = keys.memberSecret();
    expect(Buffer.from(secret).toString("hex")).toBe(TEST_SECRETS.memberSecret);
    expect(Buffer.from(keys.pepper()).toString("hex")).toBe(TEST_SECRETS.pepper);
    expect(keys.auditTag()).toEqual(pureCircuits.auditTag(secret));
    expect(keys.auditTag()).toHaveLength(32);

    // Wiping what was handed out does not touch what the manager holds.
    secret.fill(0);
    keys.pepper().fill(0);
    expect(Buffer.from(keys.memberSecret()).toString("hex")).toBe(TEST_SECRETS.memberSecret);
    expect(Buffer.from(keys.pepper()).toString("hex")).toBe(TEST_SECRETS.pepper);
  });

  it("hands the wallet seed to the opener and to nothing else", async () => {
    const keys = keyManager();
    const seen: string[] = [];
    const result = await keys.openMidnightWallet((seed) => {
      seen.push(seed);
      return Promise.resolve("opened");
    });
    expect(seen).toEqual([TEST_SECRETS.walletSeed]);
    expect(result).toBe("opened");
  });

  it("has no method that returns a private key, a seed, a root or an extended public key", () => {
    const keys = keyManager();
    expect(Object.keys(keys).sort()).toEqual([
      "allocateOneTimeKey",
      "auditTag",
      "cardanoMemberKey",
      "memberSecret",
      "openMidnightWallet",
      "pepper",
      "signWithOneTimeKey",
    ]);
    // Nothing reachable from the manager prints the root or the seed.
    expect(JSON.stringify(keys)).toBe("{}");
  });
});
