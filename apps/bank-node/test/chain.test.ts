import { encodeRegistryDatum, encodeTitleDatum, toCbor } from "@clearshade/cardano/codecs";
import { describe, expect, it } from "vitest";

import { addressHex, addressNetwork, isScriptAddress, scriptAddressHex } from "../src/chain/address.js";
import {
  ChainReadError,
  createCardanoReader,
  NotATitle,
  type KoiosFetch,
} from "../src/chain/cardano-reader.js";
import { CborError, decodeCbor } from "../src/chain/cbor.js";
import { decodeTx, MAX_TX_BYTES, TxDecodeError } from "../src/chain/tx-decode.js";
import { oneTimeKeyHash, signWithOneTimeRoot, txHashOf } from "../src/keys/derive.js";
import { TEST_SECRETS } from "./helpers.js";
import {
  encode,
  encodeTx,
  pledgeFixture,
  SPONSOR_ADDRESS,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_REF,
  TITLE_UNIT,
  type Cbor,
} from "./pledge-fixture.js";
import { REGISTRY, TITLE_DATUM } from "./saga-world.js";
import { buildTestTx } from "./tx.js";

const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));

/** The always-fail script of the committed Preprod deployment: a real script address and its hash. */
const SCRIPT_HASH = "288fea77a0f674c6080aadd8ed3ca42cd5a920bf1f00c0d3e63306e4";
const SCRIPT_BECH32 = "addr_test1wq5gl6nh5rm8f3sgp2ka3mfu5skdt2fqhu0spsxnucesdeqxrttf6";
const REGISTRY_POLICY = "baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd";
const REGISTRY_BECH32 = "addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g";

describe("addresses", () => {
  it("reads a bech32 address into the bytes a transaction holds", () => {
    expect(addressHex(SCRIPT_BECH32)).toBe(`70${SCRIPT_HASH}`);
    expect(addressHex(REGISTRY_BECH32)).toBe(scriptAddressHex(REGISTRY_POLICY));
  });

  it("refuses an address with a wrong checksum, mixed case, or of another kind", () => {
    expect(() => addressHex(`${SCRIPT_BECH32.slice(0, -1)}7`)).toThrow("checksum");
    expect(() => addressHex(SCRIPT_BECH32.toUpperCase())).toThrow("not a bech32 address");
    expect(() => addressHex("stake_test1uqevw2xnsc0pvn9t9r9c7qryfqfeerchgrlm3ea2nefr9hqp8n5xl")).toThrow();
    expect(() => addressHex("not an address")).toThrow();
    expect(() => addressHex("")).toThrow();
  });

  it("tells the network and whether a script is paid", () => {
    expect(addressNetwork(`70${SCRIPT_HASH}`)).toBe(0);
    expect(addressNetwork(`71${SCRIPT_HASH}`)).toBe(1);
    expect(addressNetwork(SPONSOR_ADDRESS)).toBe(0);
    for (const kind of ["1", "3", "5", "7"]) expect(isScriptAddress(`${kind}0${SCRIPT_HASH}`)).toBe(true);
    for (const kind of ["0", "2", "4", "6", "8", "e"])
      expect(isScriptAddress(`${kind}0${SCRIPT_HASH}`)).toBe(false);
  });
});

describe("the CBOR reader", () => {
  const read = (text: string) => decodeCbor(fromHex(text));

  it("reads integers, strings, lists, maps, tags and the three simple values", () => {
    expect(read("00")).toMatchObject({ type: "uint", value: 0n });
    expect(read("1b00000001000000ff")).toMatchObject({ type: "uint", value: 0x1000000ffn });
    expect(read("20")).toMatchObject({ type: "nint", value: -1n });
    expect(read("3903e7")).toMatchObject({ type: "nint", value: -1000n });
    expect(read("43010203")).toMatchObject({ type: "bytes", value: Uint8Array.of(1, 2, 3) });
    expect(read("6161")).toMatchObject({ type: "text", value: "a" });
    expect(read("820102")).toMatchObject({ type: "array", items: [{ value: 1n }, { value: 2n }] });
    expect(read("a10102")).toMatchObject({ type: "map", entries: [[{ value: 1n }, { value: 2n }]] });
    expect(read("d9010280")).toMatchObject({ type: "tag", tag: 258n, item: { type: "array" } });
    expect(
      [read("f4"), read("f5"), read("f6")].map((item) => (item.type === "simple" ? item.value : "?")),
    ).toEqual([false, true, null]);
  });

  it("reads indefinite-length lists, maps and byte strings, as Cardano tools write them", () => {
    expect(read("9f0102ff")).toMatchObject({ type: "array", items: [{ value: 1n }, { value: 2n }] });
    expect(read("bf0102ff")).toMatchObject({ type: "map", entries: [[{ value: 1n }, { value: 2n }]] });
    expect(read("5f4101420203ff")).toMatchObject({ type: "bytes", value: Uint8Array.of(1, 2, 3) });
  });

  it("remembers where each item's bytes are", () => {
    const item = read("8243010203a0");
    if (item.type !== "array") throw new Error("not a list");
    expect(item.items.map(({ start, end }) => [start, end])).toEqual([
      [1, 5],
      [5, 6],
    ]);
  });

  it.each([
    ["nothing", ""],
    ["bytes left over", "0000"],
    ["a list cut short", "8201"],
    ["a string longer than the input", "5a7fffffff00"],
    ["a break with nothing open", "ff"],
    ["a reserved length", "1c"],
    ["a float", "f93c00"],
    ["undefined", "f7"],
    ["a text chunk in a byte string", "5f6161ff"],
    ["text that is not UTF-8", "62c328"],
    ["a map with a key and no value", "a101"],
  ])("refuses %s", (_what, text) => {
    expect(() => read(text)).toThrow(CborError);
  });

  it("refuses an item nested deeper than a transaction ever is", () => {
    expect(() => read(`${"81".repeat(200)}00`)).toThrow("nests too deeply");
    // 32 levels, as custody's reader (apps/api) allows; one more is refused.
    expect(() => read(`${"81".repeat(33)}00`)).toThrow("nests too deeply");
    expect(read(`${"81".repeat(32)}00`).type).toBe("array");
  });
});

describe("the transaction decoder", () => {
  it("reads a transaction built and serialised by Mesh, and gives the ID Mesh gives", async () => {
    const root = fromHex(TEST_SECRETS.oneTimeRoot);
    const signer = await oneTimeKeyHash(root, 1);
    const cbor = await buildTestTx(signer);

    const tx = decodeTx(cbor);

    expect(tx.txHash).toBe(txHashOf(cbor));
    expect(tx.inputs).toEqual([{ txHash: "01".repeat(32), outputIndex: 0 }]);
    expect(tx.requiredSigners).toEqual([signer]);
    expect(tx.outputs).toHaveLength(2);
    expect(tx.outputs[0]?.lovelace).toBe(2_000_000n);
    expect(tx.outputs.reduce((sum, output) => sum + output.lovelace, tx.fee)).toBe(10_000_000n);
    expect(tx.mint.size).toBe(0);
    expect(tx.redeemers).toEqual([]);
    expect(tx.vkeyWitnesses).toBe(0);
  });

  it("gives the ID Mesh gives for the Pledge fixture, and Mesh signs exactly that transaction", async () => {
    const root = fromHex(TEST_SECRETS.oneTimeRoot);
    const cbor = encodeTx(pledgeFixture().model);
    expect(decodeTx(cbor).txHash).toBe(txHashOf(cbor));
    await expect(signWithOneTimeRoot(root, 0, cbor)).resolves.toMatch(/^a100/);
  });

  it("reads every part of a Pledge transaction", () => {
    const { model } = pledgeFixture();
    const tx = decodeTx(encodeTx(model));
    expect(tx.inputs).toEqual(model.inputs);
    expect(tx.outputs[0]).toEqual({
      address: TITLE_ADDRESS,
      lovelace: 2_000_000n,
      assets: new Map([[TITLE_UNIT, 1n]]),
      inlineDatum: model.outputs[0]?.datum,
      hasDatumHash: false,
      hasScriptRef: false,
    });
    expect(tx.collateral).toEqual(model.collateral);
    expect(tx.collateralReturn?.address).toBe(SPONSOR_ADDRESS);
    expect(tx.totalCollateral).toBe(1_000_000n);
    expect(tx.referenceInputs).toEqual(model.referenceInputs);
    expect(tx.requiredSigners).toEqual(model.requiredSigners);
    expect(tx.networkId).toBe(0);
    expect(tx.ttl).toBe(model.ttl);
    expect(tx.redeemers).toEqual([
      { tag: 0, index: model.inputs.indexOf(TITLE_REF), data: model.redeemers[0]?.data },
    ]);
    expect(tx).toMatchObject({ certificates: 0, withdrawals: 0, governance: false, hasAuxiliaryData: false });
  });

  it("sorts the inputs as the ledger does, whatever order they were written in", () => {
    const { model } = pledgeFixture();
    const sorted = decodeTx(encodeTx(model)).inputs;
    model.inputs.reverse();
    expect(decodeTx(encodeTx(model)).inputs).toEqual(sorted);
    expect((sorted[0]?.txHash ?? "") < (sorted[1]?.txHash ?? "")).toBe(true);
  });

  it("reads redeemers in the list form older tools write", () => {
    const { model } = pledgeFixture();
    const cbor = encodeTx(model);
    const data = model.redeemers[0]?.data ?? "";
    const map = Buffer.from(
      encode(
        new Map<Cbor, Cbor>([
          [
            [0, 0],
            [{ raw: data }, [500_000, 200_000_000]],
          ],
        ]),
      ),
    ).toString("hex");
    const list = Buffer.from(encode([[0, 0, { raw: data }, [500_000, 200_000_000]]])).toString("hex");
    expect(cbor).toContain(map);
    const older = decodeTx(cbor.replace(map, list));
    expect(older.redeemers).toEqual([{ tag: 0, index: 0, data }]);
    // The body did not change, so neither did the ID.
    expect(older.txHash).toBe(decodeTx(cbor).txHash);
  });

  const body = (fields: [number, Cbor][]): string =>
    Buffer.from(encode([new Map<Cbor, Cbor>(fields), new Map<Cbor, Cbor>(), true, null])).toString("hex");
  const INPUTS: Cbor = [[fromHex("11".repeat(32)), 0]];
  const OUTPUTS: Cbor = [
    new Map<Cbor, Cbor>([
      [0, fromHex(SPONSOR_ADDRESS)],
      [1, 1_000_000],
    ]),
  ];

  it("reads the smallest transaction there is", () => {
    expect(
      decodeTx(
        body([
          [0, INPUTS],
          [1, OUTPUTS],
          [2, 170_000],
        ]),
      ),
    ).toMatchObject({ fee: 170_000n, ttl: undefined, networkId: undefined });
  });

  it.each<[string, string]>([
    ["text that is not hexadecimal", "zz"],
    ["upper-case hexadecimal", "84A0A0F5F6"],
    ["something that is not a transaction", "00"],
    ["a transaction of three parts", "83a0a0f5"],
    [
      "a body with no inputs",
      body([
        [1, OUTPUTS],
        [2, 1],
      ]),
    ],
    [
      "a body with no fee",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
      ]),
    ],
    [
      "a body field the ledger does not define",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [6, 1],
      ]),
    ],
    [
      "a body field beyond the Conway era",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [23, 1],
      ]),
    ],
    [
      "an input named twice",
      body([
        [
          0,
          [
            [fromHex("11".repeat(32)), 0],
            [fromHex("11".repeat(32)), 0],
          ],
        ],
        [1, OUTPUTS],
        [2, 1],
      ]),
    ],
    [
      "a transaction ID of 31 bytes",
      body([
        [0, [[fromHex("11".repeat(31)), 0]]],
        [1, OUTPUTS],
        [2, 1],
      ]),
    ],
    [
      "a required signer named twice",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [14, [fromHex("11".repeat(28)), fromHex("11".repeat(28))]],
      ]),
    ],
    [
      "a zero quantity of a token in an output",
      body([
        [0, INPUTS],
        [
          1,
          [
            new Map<Cbor, Cbor>([
              [0, fromHex(SPONSOR_ADDRESS)],
              [
                1,
                [
                  1,
                  new Map<Cbor, Cbor>([
                    [fromHex("ab".repeat(28)), new Map<Cbor, Cbor>([[fromHex("aa"), 0]])],
                  ]),
                ],
              ],
            ]),
          ],
        ],
        [2, 1],
      ]),
    ],
    [
      "a zero quantity in the mint",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [9, new Map<Cbor, Cbor>([[fromHex("ab".repeat(28)), new Map<Cbor, Cbor>([[fromHex("aa"), 0]])]])],
      ]),
    ],
    [
      "an old-style output whose datum hash is not 32 bytes",
      body([
        [0, INPUTS],
        [1, [[fromHex(SPONSOR_ADDRESS), 1, fromHex("11".repeat(31))]]],
        [2, 1],
      ]),
    ],
    ["a transaction larger than the ledger takes", "00".repeat(70_000)],
    [
      "a required signer of 32 bytes",
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [14, [fromHex("11".repeat(32))]],
      ]),
    ],
    [
      "an output with an unknown field",
      body([
        [0, INPUTS],
        [
          1,
          [
            new Map<Cbor, Cbor>([
              [0, fromHex(SPONSOR_ADDRESS)],
              [1, 1],
              [4, 1],
            ]),
          ],
        ],
        [2, 1],
      ]),
    ],
    [
      "an inline datum not wrapped in tag 24",
      body([
        [0, INPUTS],
        [
          1,
          [
            new Map<Cbor, Cbor>([
              [0, fromHex(SPONSOR_ADDRESS)],
              [1, 1],
              [2, [1, fromHex("d87980")]],
            ]),
          ],
        ],
        [2, 1],
      ]),
    ],
    [
      "a negative amount in an output",
      body([
        [0, INPUTS],
        [
          1,
          [
            new Map<Cbor, Cbor>([
              [0, fromHex(SPONSOR_ADDRESS)],
              [
                1,
                [
                  1,
                  new Map<Cbor, Cbor>([
                    [fromHex("ab".repeat(28)), new Map<Cbor, Cbor>([[fromHex("aa"), -1]])],
                  ]),
                ],
              ],
            ]),
          ],
        ],
        [2, 1],
      ]),
    ],
  ])("refuses %s", (_what, cbor) => {
    expect(() => decodeTx(cbor)).toThrow(TxDecodeError);
  });

  it("counts a mint, withdrawal or certificate field that is present and empty", () => {
    const empty = decodeTx(
      body([
        [0, INPUTS],
        [1, OUTPUTS],
        [2, 1],
        [4, []],
        [5, new Map<Cbor, Cbor>()],
        [9, new Map<Cbor, Cbor>()],
      ]),
    );
    expect(empty).toMatchObject({ certificates: 1, withdrawals: 1, mintPresent: true });
    expect(empty.mint.size).toBe(0);
    expect(
      decodeTx(
        body([
          [0, INPUTS],
          [1, OUTPUTS],
          [2, 1],
        ]),
      ),
    ).toMatchObject({ certificates: 0, withdrawals: 0, mintPresent: false });
  });

  it("says a transaction that is too large is too large, before reading it", () => {
    expect(() => decodeTx("00".repeat(70_000))).toThrow("too large");
    expect(MAX_TX_BYTES).toBe(65_536);
  });

  it("refuses a body that names a field twice: tools could disagree on which one counts", () => {
    const once = body([
      [0, INPUTS],
      [1, OUTPUTS],
      [2, 1],
      [3, 100],
    ]);
    // The same body with field 3 written twice: a5 (five entries) and a second "03 18 c8".
    const twice = once.replace("a4", "a5").replace("031864", "0318640318c8");
    expect(twice).not.toBe(once);
    expect(() => decodeTx(twice)).toThrow("twice");
  });

  it("refuses a transaction marked as failing its scripts", () => {
    const failing = Buffer.from(
      encode([
        new Map<Cbor, Cbor>([
          [0, INPUTS],
          [1, OUTPUTS],
          [2, 1],
        ]),
        new Map<Cbor, Cbor>(),
        false,
        null,
      ]),
    ).toString("hex");
    expect(() => decodeTx(failing)).toThrow("failing its scripts");
  });
});

describe("the Koios chain reader", () => {
  const TITLE_POLICY = "ab".repeat(28);
  const TITLE_BECH32 = SCRIPT_BECH32;
  type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

  function reader(answers: Record<string, unknown>, token?: string) {
    const calls: Call[] = [];
    const fetcher: KoiosFetch = (url, init) => {
      const path = url.replace("https://koios.test/api/v1", "");
      calls.push({
        url,
        method: init.method,
        body: init.body ? (JSON.parse(init.body) as unknown) : undefined,
        headers: init.headers,
      });
      const answer = answers[path];
      if (answer === undefined)
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve([]) });
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer) });
    };
    const chain = createCardanoReader({
      koiosUrl: "https://koios.test/api/v1/",
      ...(token ? { koiosApiToken: token } : {}),
      titlePolicyId: TITLE_POLICY,
      titleAddress: TITLE_BECH32,
      registryPolicyId: REGISTRY_POLICY,
      registryAddress: REGISTRY_BECH32,
      fetch: fetcher,
    });
    return { chain, calls };
  }

  const titleDatum = toCbor(encodeTitleDatum(TITLE_DATUM));
  const titleUtxo = (overrides: Record<string, unknown> = {}) => ({
    tx_hash: "11".repeat(32),
    tx_index: 0,
    address: TITLE_BECH32,
    value: "2000000",
    inline_datum: { bytes: titleDatum, value: {} },
    asset_list: [{ policy_id: TITLE_POLICY, asset_name: TITLE_ID, quantity: "1" }],
    is_spent: false,
    ...overrides,
  });

  it("finds a title by its policy token and reads its datum", async () => {
    const { chain, calls } = reader({ "/asset_utxos": [titleUtxo()] });

    const title = await chain.titleByToken(TITLE_ID);

    expect(title).toEqual({
      ref: { txHash: "11".repeat(32), outputIndex: 0 },
      address: `70${SCRIPT_HASH}`,
      lovelace: 2_000_000n,
      assets: new Map([[TITLE_POLICY + TITLE_ID, 1n]]),
      datum: TITLE_DATUM,
      datumCbor: titleDatum,
    });
    // By the token, never by an address.
    expect(calls).toEqual([
      expect.objectContaining({
        method: "POST",
        url: "https://koios.test/api/v1/asset_utxos",
        body: { _asset_list: [[TITLE_POLICY, TITLE_ID]], _extended: true },
      }),
    ]);
  });

  it("answers null when no unspent output holds the token", async () => {
    await expect(reader({ "/asset_utxos": [] }).chain.titleByToken(TITLE_ID)).resolves.toBeNull();
    await expect(
      reader({ "/asset_utxos": [titleUtxo({ is_spent: true })] }).chain.titleByToken(TITLE_ID),
    ).resolves.toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["the token at another address", { address: REGISTRY_BECH32 }],
    ["an output with no inline datum", { inline_datum: null }],
    ["a datum that is not a title datum", { inline_datum: { bytes: "d87980" } }],
    ["two of the token", { asset_list: [{ policy_id: TITLE_POLICY, asset_name: TITLE_ID, quantity: "2" }] }],
    ["an output without the token it was found by", { asset_list: [] }],
  ])("refuses %s: that is not a title", async (_what, overrides) => {
    const refusal = await reader({ "/asset_utxos": [titleUtxo(overrides)] })
      .chain.titleByToken(TITLE_ID)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(NotATitle);
    expect((refusal as NotATitle).code).toBe("not_a_title");
  });

  it("refuses a token that sits in two outputs, and a title ID that is not one", async () => {
    const two = reader({ "/asset_utxos": [titleUtxo(), titleUtxo({ tx_index: 1 })] });
    await expect(two.chain.titleByToken(TITLE_ID)).rejects.toBeInstanceOf(NotATitle);
    const none = reader({});
    await expect(none.chain.titleByToken("xyz")).rejects.toBeInstanceOf(NotATitle);
    expect(none.calls).toHaveLength(0);
  });

  it("finds the registry by its auth token, at its own script", async () => {
    const registryUtxo = {
      tx_hash: "66".repeat(32),
      tx_index: 0,
      address: REGISTRY_BECH32,
      value: "3000000",
      inline_datum: { bytes: toCbor(encodeRegistryDatum(REGISTRY)) },
      asset_list: [{ policy_id: REGISTRY_POLICY, asset_name: "7265676973747279", quantity: "1" }],
    };
    const { chain, calls } = reader({ "/asset_utxos": [registryUtxo] });
    await expect(chain.registry()).resolves.toEqual({
      ref: { txHash: "66".repeat(32), outputIndex: 0 },
      datum: REGISTRY,
    });
    expect(calls[0]?.body).toEqual({ _asset_list: [[REGISTRY_POLICY, "7265676973747279"]], _extended: true });

    await expect(reader({ "/asset_utxos": [] }).chain.registry()).rejects.toMatchObject({
      code: "registry_not_found",
    });
    await expect(
      reader({ "/asset_utxos": [{ ...registryUtxo, address: TITLE_BECH32 }] }).chain.registry(),
    ).rejects.toMatchObject({
      code: "registry_not_at_its_script",
    });
    await expect(
      reader({ "/asset_utxos": [{ ...registryUtxo, inline_datum: { bytes: "d87980" } }] }).chain.registry(),
    ).rejects.toMatchObject({ code: "registry_datum_unreadable" });
  });

  it("reads a transaction's confirmations, and null when the chain does not have it", async () => {
    const hash = "aa".repeat(32);
    const on = reader({ "/tx_status": [{ tx_hash: hash, num_confirmations: 4 }] });
    await expect(on.chain.confirmations(hash)).resolves.toBe(4);
    expect(on.calls[0]?.body).toEqual({ _tx_hashes: [hash] });
    await expect(
      reader({ "/tx_status": [{ tx_hash: hash, num_confirmations: null }] }).chain.confirmations(hash),
    ).resolves.toBeNull();
    await expect(reader({ "/tx_status": [] }).chain.confirmations(hash)).resolves.toBeNull();
    // An answer about another transaction says nothing about this one.
    await expect(
      reader({ "/tx_status": [{ tx_hash: "bb".repeat(32), num_confirmations: 9 }] }).chain.confirmations(
        hash,
      ),
    ).resolves.toBeNull();
  });

  it("reads outputs with whether they are spent, and only the ones asked for", async () => {
    const ref = { txHash: "33".repeat(32), outputIndex: 1 };
    const { chain, calls } = reader({
      "/utxo_info": [
        {
          tx_hash: ref.txHash,
          tx_index: 1,
          address: SCRIPT_BECH32,
          value: 5_000_000,
          asset_list: null,
          is_spent: true,
        },
        { tx_hash: "44".repeat(32), tx_index: 0, address: SCRIPT_BECH32, value: "1", is_spent: false },
      ],
    });
    await expect(chain.outputs([ref])).resolves.toEqual([
      { ref, address: `70${SCRIPT_HASH}`, lovelace: 5_000_000n, assets: new Map(), spent: true },
    ]);
    expect(calls[0]?.body).toEqual({ _utxo_refs: [`${ref.txHash}#1`], _extended: true });
    await expect(reader({}).chain.outputs([])).resolves.toEqual([]);
  });

  it("reads the tip's slot", async () => {
    const { chain, calls } = reader({ "/tip": [{ abs_slot: 123_456_789, block_no: 1 }] });
    await expect(chain.tipSlot()).resolves.toBe(123_456_789);
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://koios.test/api/v1/tip" });
    await expect(reader({ "/tip": [{ abs_slot: "42" }] }).chain.tipSlot()).resolves.toBe(42);
  });

  it("fails with a code, never a guess, when Koios is down or answers something else", async () => {
    await expect(reader({}).chain.tipSlot()).rejects.toMatchObject({ code: "koios_http_404" });
    await expect(
      reader({ "/tip": new Error("getaddrinfo ENOTFOUND koios.test") }).chain.tipSlot(),
    ).rejects.toMatchObject({
      code: "koios_unreachable",
    });
    await expect(reader({ "/tip": [] }).chain.tipSlot()).rejects.toMatchObject({
      code: "koios_unexpected_tip",
    });
    await expect(reader({ "/tip": { abs_slot: 1 } }).chain.tipSlot()).rejects.toBeInstanceOf(ChainReadError);
    await expect(
      reader({ "/asset_utxos": [{ tx_hash: "short" }] }).chain.titleByToken(TITLE_ID),
    ).rejects.toMatchObject({
      code: "koios_unexpected_asset_utxos",
    });
    await expect(reader({ "/tx_status": {} }).chain.confirmations("aa".repeat(32))).rejects.toMatchObject({
      code: "koios_unexpected_tx_status",
    });
  });

  it("sends the Koios token when there is one, and no other credential", async () => {
    const withToken = reader({ "/tip": [{ abs_slot: 1 }] }, "koios-test-token-123456");
    await withToken.chain.tipSlot();
    expect(withToken.calls[0]?.headers).toEqual({
      accept: "application/json",
      authorization: "Bearer koios-test-token-123456",
    });
    const without = reader({ "/tip": [{ abs_slot: 1 }] });
    await without.chain.tipSlot();
    expect(without.calls[0]?.headers).toEqual({ accept: "application/json" });
  });
});
