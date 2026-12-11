import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  COLLATERAL_MIN_LOVELACE,
  feeSponsorFromMnemonic,
  loadFeeSponsor,
  pickOutputs,
  poolState,
  refOf,
  SponsorError,
  sponsorWitness,
  type FeeSponsor,
  type SponsorCheck,
} from "../../src/sponsor/sponsor.js";
import { keyHashOf, verifyWitness } from "../../src/transactions/tx-bytes.js";
import { SPONSOR_KEY } from "../titles/harness.js";

/*
 * TEST VALUE: a recovery phrase that is published as a test vector (twenty-three times "abandon",
 * then "art"). It is the key of nothing: no wallet on any network should hold funds under it.
 */
const TEST_MNEMONIC = [...Array<string>(23).fill("abandon"), "art"];

const folder = mkdtempSync(join(tmpdir(), "cs-sponsor-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const utxo = (lovelace: bigint, id: number, extra: { unit: string; quantity: string }[] = []) => ({
  input: { txHash: id.toString(16).padStart(64, "0"), outputIndex: 0 },
  output: {
    address: "addr_test1_the_sponsor_of_the_tests",
    amount: [{ unit: "lovelace", quantity: String(lovelace) }, ...extra],
  },
});

describe("the fee sponsor's key file", { timeout: 60_000 }, () => {
  // Opening a wallet loads Mesh's cryptography, which takes a few seconds the first time.
  it("opens the wallet of the key file, checks it against the file, and signs with its key only", async () => {
    const opened = await feeSponsorFromMnemonic(TEST_MNEMONIC);
    expect(opened.address).toMatch(/^addr_test1/);
    expect(opened.keyHash).toMatch(/^[0-9a-f]{56}$/);

    const path = join(folder, "fee-sponsor.json");
    writeFileSync(
      path,
      JSON.stringify({
        role: "fee-sponsor",
        network: "preprod",
        mnemonic: TEST_MNEMONIC.join(" "),
        address: opened.address,
        keyHash: opened.keyHash,
      }),
    );
    const sponsor = await loadFeeSponsor(path);
    expect(sponsor).toMatchObject({ address: opened.address, keyHash: opened.keyHash });
    // The signer has an address, a key hash and one function. The phrase is not on it.
    expect(Object.keys(sponsor).sort()).toEqual(["address", "keyHash", "witness"]);
    expect(JSON.stringify(sponsor)).not.toContain("abandon");

    // A file whose address is another wallet's is refused, without a word of its content.
    const wrong = join(folder, "wrong.json");
    writeFileSync(
      wrong,
      JSON.stringify({
        mnemonic: TEST_MNEMONIC.join(" "),
        address: opened.address,
        keyHash: "00".repeat(28),
      }),
    );
    const mismatch = await loadFeeSponsor(wrong).catch((error: unknown) => error as SponsorError);
    expect(mismatch).toMatchObject({ code: "key-file-mismatch" });
    expect(String((mismatch as Error).message)).not.toMatch(/abandon|art\b/);
  });

  it("refuses a missing or malformed key file by naming the problem, never the content", async () => {
    const cases: [string, string | null, string][] = [
      ["missing.json", null, "key-file-unreadable"],
      ["not-json.json", "this is a secret phrase that is not json", "key-file-invalid"],
      [
        "no-phrase.json",
        JSON.stringify({ address: "addr_test1qqq", keyHash: "00".repeat(28) }),
        "key-file-invalid",
      ],
      [
        "mainnet.json",
        JSON.stringify({ mnemonic: TEST_MNEMONIC.join(" "), address: "addr1qxyz", keyHash: "00".repeat(28) }),
        "key-file-invalid",
      ],
    ];
    for (const [name, content, code] of cases) {
      const path = join(folder, name);
      if (content !== null) writeFileSync(path, content);
      const error = await loadFeeSponsor(path).catch((thrown: unknown) => thrown as SponsorError);
      expect(error, name).toBeInstanceOf(SponsorError);
      expect((error as SponsorError).code, name).toBe(code);
      expect((error as Error).message).not.toMatch(/secret phrase|abandon|addr/);
    }
  });
});

describe("the fee sponsor's pool", () => {
  const pool = [utxo(20_000_000n, 1), utxo(20_000_000n, 2), utxo(5_000_000n, 3), utxo(5_000_000n, 4)];

  it("picks one fee output and one collateral output that nothing has reserved", () => {
    const first = pickOutputs(pool, new Set());
    expect(first.refs).toEqual([refOf(pool[0]!), refOf(pool[2]!)]);
    const second = pickOutputs(pool, new Set(first.refs));
    expect(second.refs).toEqual([refOf(pool[1]!), refOf(pool[3]!)]);
    expect(new Set([...first.refs, ...second.refs]).size).toBe(4);
    expect(() => pickOutputs(pool, new Set([...first.refs, ...second.refs]))).toThrow(SponsorError);
  });

  it("never picks an output that carries a token, a datum or a script, and never one that is too small", () => {
    const token = utxo(20_000_000n, 5, [{ unit: `${"ab".repeat(28)}74`, quantity: "1" }]);
    const withDatum = {
      ...utxo(20_000_000n, 6),
      output: { ...utxo(20_000_000n, 6).output, plutusData: "d87980" },
    };
    const small = utxo(COLLATERAL_MIN_LOVELACE - 1n, 7);
    expect(() => pickOutputs([token, withDatum, small], new Set())).toThrow(/no fee sponsor output is free/);
    // With no small output left, a second fee output stands in as collateral.
    const fees = [utxo(20_000_000n, 8), utxo(30_000_000n, 9)];
    expect(pickOutputs(fees, new Set()).refs).toEqual([refOf(fees[0]!), refOf(fees[1]!)]);
    expect(() => pickOutputs([fees[0]!], new Set())).toThrow(SponsorError);
  });

  it("reports what is free and the balance", () => {
    expect(poolState(pool, new Set([refOf(pool[0]!)]))).toEqual({
      freeFee: 1,
      freeCollateral: 2,
      balance: 50_000_000n,
    });
  });
});

describe("the fee sponsor's signing policy", () => {
  let signed = 0;
  const sponsor: FeeSponsor = {
    address: "addr_test1_the_sponsor_of_the_tests",
    keyHash: SPONSOR_KEY.keyHash,
    witness: (txCbor) => {
      signed += 1;
      return Promise.resolve(SPONSOR_KEY.witness(txCbor));
    },
  };
  const TX_HASH = "7a".repeat(32);
  const TITLE = "addr_test1_the_title_script_of_the_tests";
  const fee = "0".repeat(63) + "1#0";
  /** A transfer: the title in and out, the sponsor's fee output in, its change out. */
  const check = (changes: Partial<SponsorCheck> = {}): SponsorCheck => ({
    status: "built",
    // The fake signer signs whatever text it is given as the hash.
    txCbor: TX_HASH,
    txHash: TX_HASH,
    bodyHash: TX_HASH,
    others: [{ keyHash: "0e".repeat(28), present: true }],
    reserved: [fee, `${"0".repeat(63)}3#0`],
    inputs: [
      { ref: fee, address: sponsor.address, lovelace: 20_000_000n },
      { ref: `${"c3".repeat(32)}#1`, address: TITLE, lovelace: 3_000_000n },
    ],
    outputs: [
      { address: TITLE, lovelace: 3_000_000n },
      { address: sponsor.address, lovelace: 19_700_000n },
    ],
    fee: 300_000n,
    titleAddress: TITLE,
    ...changes,
  });
  const refusal = (changes: Partial<SponsorCheck>) =>
    sponsorWitness(sponsor, check(changes)).then(
      () => "signed",
      (error: unknown) => (error instanceof SponsorError ? error.code : `threw ${String(error)}`),
    );

  it("signs a built transaction that has every other witness and gives its ADA back, less the fee", async () => {
    const witness = await sponsorWitness(sponsor, check());
    expect(keyHashOf(witness.publicKey)).toBe(SPONSOR_KEY.keyHash);
    expect(verifyWitness(witness, TX_HASH)).toBe(true);
    // A new title's deposit comes from the sponsor: 3 ADA into the title script, with no title input.
    expect(
      await refusal({
        inputs: [{ ref: fee, address: sponsor.address, lovelace: 20_000_000n }],
        outputs: [
          { address: TITLE, lovelace: 3_000_000n },
          { address: sponsor.address, lovelace: 16_700_000n },
        ],
      }),
    ).toBe("signed");
  });

  it("refuses anything else, and signs nothing", async () => {
    const before = signed;
    for (const status of ["signed", "submitted", "confirmed", "failed", "expired"])
      expect(await refusal({ status })).toBe("not-built");
    // The sponsor signs last.
    expect(await refusal({ others: [{ keyHash: "0e".repeat(28), present: false }] })).toBe("witness-missing");
    expect(
      await refusal({
        others: [
          { keyHash: "0e".repeat(28), present: true },
          { keyHash: "1f".repeat(28), present: false },
        ],
      }),
    ).toBe("witness-missing");
    // Not the stored body.
    expect(await refusal({ bodyHash: "7b".repeat(32) })).toBe("body-changed");
    // Its ADA goes somewhere else: to another address, into the title output, or simply missing.
    expect(
      await refusal({
        outputs: [
          { address: TITLE, lovelace: 3_000_000n },
          { address: sponsor.address, lovelace: 9_700_000n },
          { address: "addr_test1_someone_else", lovelace: 10_000_000n },
        ],
      }),
    ).toBe("funds-leave");
    expect(
      await refusal({
        outputs: [
          { address: TITLE, lovelace: 13_000_000n },
          { address: sponsor.address, lovelace: 9_700_000n },
        ],
      }),
    ).toBe("funds-leave");
    expect(
      await refusal({
        outputs: [
          { address: TITLE, lovelace: 3_000_000n },
          { address: sponsor.address, lovelace: 19_699_999n },
        ],
      }),
    ).toBe("funds-leave");
    expect(await refusal({ fee: 300_001n })).toBe("signed");
    // An output of the sponsor's that this transaction did not reserve.
    expect(
      await refusal({
        inputs: [
          { ref: fee, address: sponsor.address, lovelace: 20_000_000n },
          { ref: `${"0".repeat(63)}9#0`, address: sponsor.address, lovelace: 20_000_000n },
          { ref: `${"c3".repeat(32)}#1`, address: TITLE, lovelace: 3_000_000n },
        ],
        outputs: [
          { address: TITLE, lovelace: 3_000_000n },
          { address: sponsor.address, lovelace: 39_700_000n },
        ],
      }),
    ).toBe("input-not-reserved");
    expect(signed).toBe(before + 1);
  });
});
