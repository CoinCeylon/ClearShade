import { describe, expect, it } from "vitest";

import {
  checkRegistryUpdateTx,
  explainRegistryTxRefusal,
  RegistryTxError,
  type RegistryTxRefusal,
  type RegistryUpdateExpectation,
} from "@/lib/admin/check-registry-update-tx";
import { bytesToHex } from "@/lib/cardano/cbor";
import { preprodSlotAt } from "@/lib/cardano/slots";
import { BODY } from "@/lib/cardano/tx";
import { cbor, encodeRegistryDatum, plutus, type BodyToWrite } from "@/lib/cardano/write";
import { MAX_FEE } from "@/lib/wallet/check-buy-tx";

import {
  AUTH_NFT,
  NEW_KEY,
  nextRegistry,
  NOW,
  REGISTRY_ADDRESS_HEX,
  REGISTRY_TOKEN,
  REGISTRY_UTXO,
  signedRegistry,
  SIGNER_1,
  SIGNER_2,
  SIGNER_3,
  STRANGER,
  UPDATE_SPONSOR,
  UPDATE_VALID_TO,
  updateTx,
} from "./admin-fixtures";
import * as f from "./chain-fixtures";

/*
 * What an admin is asked to sign (issue #57): the registry update is read from its own bytes and
 * held against the registry on Cardano. Each test changes one thing in a transaction that passes.
 */

const expectation = (change: Partial<RegistryUpdateExpectation> = {}): RegistryUpdateExpectation => ({
  token: REGISTRY_TOKEN,
  utxo: REGISTRY_UTXO,
  current: signedRegistry(),
  now: NOW,
  ...change,
});

function refusalOf(tx: string, expected = expectation()): RegistryTxRefusal | "passed" {
  try {
    checkRegistryUpdateTx(tx, expected);
    return "passed";
  } catch (error) {
    if (error instanceof RegistryTxError) return error.code;
    throw error;
  }
}
const changed = (change: (body: BodyToWrite) => void) => refusalOf(updateTx(change));
const registryOutput = (body: BodyToWrite) => body.outputs[0]!;

describe("a registry update as the platform is expected to build it", () => {
  it("passes, and says what it would do from its own bytes", () => {
    expect(checkRegistryUpdateTx(updateTx(), expectation())).toEqual({
      next: nextRegistry(),
      signers: [SIGNER_1, SIGNER_2],
      otherSigners: [],
      fee: 412_345n,
      validUntil: UPDATE_VALID_TO,
    });
  });

  it("reads the new registry from the output's datum, whatever it is", () => {
    const next = signedRegistry({ banks: [f.LENDER], threshold: 3 });
    expect(checkRegistryUpdateTx(updateTx(undefined, next), expectation()).next).toEqual(next);
  });

  it("passes with every admin named, and with a signer that is no admin beside them", () => {
    const all = checkRegistryUpdateTx(
      updateTx(undefined, undefined, [SIGNER_3, SIGNER_1, SIGNER_2]),
      expectation(),
    );
    expect(all.signers).toEqual([SIGNER_3, SIGNER_1, SIGNER_2]);

    const withSponsor = checkRegistryUpdateTx(
      updateTx(undefined, undefined, [SIGNER_1, UPDATE_SPONSOR, SIGNER_2]),
      expectation(),
    );
    expect(withSponsor.signers).toEqual([SIGNER_1, SIGNER_2]);
    expect(withSponsor.otherSigners).toEqual([UPDATE_SPONSOR]);
  });

  it("passes whichever place the registry's output and input have", () => {
    expect(
      changed((body) => {
        body.outputs.reverse();
        body.inputs.reverse();
      }),
    ).toBe("passed");
  });

  it("passes an update that replaces every admin: the current ones sign it", () => {
    const next = signedRegistry({ admins: [NEW_KEY], threshold: 1 });
    expect(refusalOf(updateTx(undefined, next))).toBe("passed");
  });
});

describe("a transaction that cannot be read", () => {
  it.each([
    ["nothing", ""],
    ["not hexadecimal", "zz"],
    ["half a transaction", updateTx().slice(0, 80)],
    ["bytes after the transaction", `${updateTx()}00`],
    ["a witness set", bytesToHex(cbor.map([[cbor.uint(0), cbor.array([])]]))],
  ])("is refused: %s", (_, tx) => {
    expect(refusalOf(tx)).toBe("unreadable");
  });
});

describe("the frame of the transaction", () => {
  it("is refused with a mint or a burn, of the registry's token or of any other", () => {
    expect(changed((body) => (body.mint = [{ ...AUTH_NFT, quantity: 1n }]))).toBe("mints");
    expect(changed((body) => (body.mint = [{ ...AUTH_NFT, quantity: -1n }]))).toBe("mints");
    expect(
      changed((body) => (body.mint = [{ policyId: "0b".repeat(28), assetName: "01", quantity: 5n }])),
    ).toBe("mints");
  });

  it.each([
    ["a certificate", BODY.certificates],
    ["a withdrawal", BODY.withdrawals],
    ["a vote", BODY.votes],
    ["a proposal", BODY.proposals],
    ["a treasury amount", BODY.treasury],
    ["a donation", BODY.donation],
    ["a part with an unknown number", 99],
  ])("is refused with %s", (_, part) => {
    expect(changed((body) => (body.more = [[part, cbor.array([])]]))).toBe("unexpected-part");
  });

  it("is refused for mainnet, and passes when it names the test network", () => {
    expect(changed((body) => (body.networkId = 1))).toBe("wrong-network");
    expect(changed((body) => (body.networkId = 0))).toBe("passed");
  });

  it("is refused without an end to its validity", () => {
    expect(changed((body) => delete body.validUntil)).toBe("validity");
  });

  it("is refused once its validity has ended, to the second", () => {
    expect(refusalOf(updateTx(), expectation({ now: UPDATE_VALID_TO }))).toBe("tx-expired");
    expect(refusalOf(updateTx(), expectation({ now: UPDATE_VALID_TO - 1 }))).toBe("passed");
    expect(changed((body) => (body.validUntil = BigInt(preprodSlotAt(NOW - 1000))))).toBe("tx-expired");
  });

  it("is refused with a fee far above what an update costs", () => {
    expect(changed((body) => (body.fee = MAX_FEE + 1n))).toBe("fee-too-high");
    expect(changed((body) => (body.fee = MAX_FEE))).toBe("passed");
  });
});

describe("the registry's input", () => {
  it("is refused when it does not spend the output that holds the registry now", () => {
    expect(changed((body) => (body.inputs = [{ txHash: "d8".repeat(32), index: 0 }]))).toBe(
      "registry-not-spent",
    );
  });

  it("is refused when the registry has moved on since the update was built", () => {
    const moved = { txHash: "6f".repeat(32), index: 0 };
    expect(refusalOf(updateTx(), expectation({ utxo: moved }))).toBe("registry-not-spent");
  });

  it("is refused when it spends another output of the same transaction", () => {
    expect(refusalOf(updateTx(), expectation({ utxo: { ...REGISTRY_UTXO, index: 1 } }))).toBe(
      "registry-not-spent",
    );
    expect(changed((body) => (body.inputs[0] = { ...REGISTRY_UTXO, index: 2 }))).toBe("registry-not-spent");
  });

  it("is not satisfied by the registry's output as collateral or as a reference", () => {
    expect(
      changed((body) => {
        body.inputs = [{ txHash: "d8".repeat(32), index: 0 }];
        body.collateral = [REGISTRY_UTXO];
        body.referenceInputs = [REGISTRY_UTXO];
      }),
    ).toBe("registry-not-spent");
  });
});

describe("the registry's output", () => {
  it("is refused when the registry is not returned to its address", () => {
    expect(changed((body) => (registryOutput(body).address = `60${UPDATE_SPONSOR}`))).toBe("registry-output");
    expect(changed((body) => body.outputs.shift())).toBe("registry-output");
  });

  it("is refused when the registry's address is not a test address", () => {
    const token = { ...REGISTRY_TOKEN, address: "addr1wpaveyshpnq5fn0ke3uxd329tgd509445eeqd3s2pzmk0qgz9xn5" };
    expect(refusalOf(updateTx(), expectation({ token }))).toBe("registry-output");
  });

  it("is refused with two outputs at the registry's address", () => {
    expect(
      changed((body) => body.outputs.push({ address: REGISTRY_ADDRESS_HEX, lovelace: 2_000_000n })),
    ).toBe("registry-output");
  });

  it.each([
    ["without the token", []],
    ["with two of the token", [{ ...AUTH_NFT, quantity: 2n }]],
    ["with a token of the policy under another name", [{ ...AUTH_NFT, assetName: "72656769" }]],
    ["with a token of the same name under another policy", [{ ...AUTH_NFT, policyId: "0b".repeat(28) }]],
    [
      "with another token beside it",
      [{ ...AUTH_NFT }, { policyId: "0b".repeat(28), assetName: "01", quantity: 1n }],
    ],
  ])("is refused %s", (_, assets) => {
    expect(changed((body) => (registryOutput(body).assets = assets))).toBe("registry-output");
  });

  it("is refused when the output also stores a script", () => {
    expect(changed((body) => (registryOutput(body).scriptRef = true))).toBe("registry-output");
  });

  it("is refused when a token of the registry's policy goes anywhere else", () => {
    const stray = { ...AUTH_NFT, assetName: "66616b65" };
    expect(changed((body) => (body.outputs[1]!.assets = [stray]))).toBe("token-elsewhere");
    expect(changed((body) => (body.collateralReturn!.assets = [stray]))).toBe("token-elsewhere");
    // Another policy's token in the change is the sponsor's own business.
    expect(
      changed(
        (body) => (body.outputs[1]!.assets = [{ policyId: "0b".repeat(28), assetName: "01", quantity: 1n }]),
      ),
    ).toBe("passed");
  });
});

describe("the new registry", () => {
  const withDatum = (datum: Uint8Array | undefined, hash?: string) =>
    changed((body) => {
      const output = registryOutput(body);
      delete output.inlineDatum;
      if (datum) output.inlineDatum = datum;
      if (hash) output.datumHash = hash;
    });

  it("is refused without a datum, or with only the hash of one", () => {
    expect(withDatum(undefined)).toBe("registry-datum");
    expect(withDatum(undefined, "d1".repeat(32))).toBe("registry-datum");
  });

  it("is refused when the datum is not a registry", () => {
    expect(withDatum(plutus.constr(0, [plutus.int(1)]))).toBe("registry-datum");
    expect(withDatum(plutus.int(7))).toBe("registry-datum");
    expect(withDatum(plutus.constr(1, []))).toBe("registry-datum");
  });

  it.each([
    ["a threshold of 0", { threshold: 0 }],
    ["a threshold above the number of admins", { threshold: 4 }],
    ["an admin twice", { admins: [SIGNER_1, SIGNER_1, SIGNER_2] }],
    ["a bank twice", { banks: [f.LENDER, f.LENDER] }],
    [
      "a carrier code twice",
      {
        carriers: [
          { key: f.CARRIER, codeHex: f.DEMO_CODE, code: "DEMO" },
          { key: NEW_KEY, codeHex: f.DEMO_CODE, code: "DEMO" },
        ],
      },
    ],
    ["a carrier code in lower case", { carriers: [{ key: f.CARRIER, codeHex: "64656d6f", code: "demo" }] }],
    ["a version of zero", { version: 0 }],
  ])("is refused with %s", (_, patch) => {
    expect(withDatum(encodeRegistryDatum(signedRegistry(patch)))).toBe("registry-datum");
  });

  it("passes when it raises the version, as each update by the registry script does", () => {
    expect(refusalOf(updateTx(undefined, signedRegistry({ version: 2 })))).toBe("passed");
  });

  it("passes when it changes nothing: Cardano would accept it, and the page says it changes nothing", () => {
    expect(refusalOf(updateTx(undefined, signedRegistry()))).toBe("passed");
  });
});

describe("the signers the transaction names", () => {
  const signedBy = (...signers: string[]) => refusalOf(updateTx(undefined, undefined, signers));

  it("is refused with fewer current admins than the threshold", () => {
    expect(signedBy(SIGNER_1)).toBe("too-few-signers");
    expect(signedBy()).toBe("too-few-signers");
    expect(changed((body) => delete body.requiredSigners)).toBe("too-few-signers");
  });

  it("does not count a key that is no admin, or the same admin twice", () => {
    expect(signedBy(SIGNER_1, STRANGER)).toBe("too-few-signers");
    expect(signedBy(SIGNER_1, SIGNER_1)).toBe("too-few-signers");
  });

  it("counts against the registry as it is now, not the one the update would make", () => {
    // The update names a new admin and lowers the threshold to 1: two current admins are still needed.
    const next = signedRegistry({ admins: [NEW_KEY], threshold: 1 });
    expect(refusalOf(updateTx(undefined, next, [NEW_KEY]))).toBe("too-few-signers");
    expect(refusalOf(updateTx(undefined, next, [SIGNER_1]))).toBe("too-few-signers");

    // With a threshold of 1 today, one current admin is enough.
    const one = expectation({ current: signedRegistry({ threshold: 1 }) });
    expect(refusalOf(updateTx(undefined, undefined, [SIGNER_3]), one)).toBe("passed");
  });

  it("names each admin once, however often the transaction does", () => {
    const summary = checkRegistryUpdateTx(
      updateTx(undefined, undefined, [SIGNER_1, SIGNER_2, SIGNER_1]),
      expectation(),
    );
    expect(summary.signers).toEqual([SIGNER_1, SIGNER_2]);
  });
});

describe("the words for a refusal", () => {
  const CODES: RegistryTxRefusal[] = [
    "unreadable",
    "unexpected-part",
    "wrong-network",
    "validity",
    "tx-expired",
    "registry-not-spent",
    "mints",
    "registry-output",
    "registry-datum",
    "token-elsewhere",
    "too-few-signers",
    "fee-too-high",
  ];

  it("has a sentence of its own for each", () => {
    const sentences = CODES.map(explainRegistryTxRefusal);
    expect(new Set(sentences).size).toBe(CODES.length);
    for (const sentence of sentences) expect(sentence).toMatch(/^The .*transaction.+\.$/);
  });

  it("tells the admin to prepare the update again when it expired or the registry moved", () => {
    expect(explainRegistryTxRefusal("tx-expired")).toMatch(/Prepare the update again/);
    expect(explainRegistryTxRefusal("registry-not-spent")).toMatch(/Prepare it again/);
  });
});
