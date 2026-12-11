import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ChainStateError,
  encodeRegistryDatum,
  enterpriseKeyAddress,
  findRegistryUtxo,
  findTitleUtxo,
  REGISTRY_ASSET_NAME,
  toCbor,
} from "../src/index.js";
import {
  contracts,
  FakeChain,
  registryUtxo,
  strangerKey,
  TITLE_ID,
  TITLE_REF,
  titleUtxo,
} from "./chain-fixture.js";
import { registryDatum, titleActive, titlePledged } from "./fixtures.js";

const reader = (utxos: UTxO[]) => ({ provider: new FakeChain(utxos), deployment: contracts });
const unit = `${contracts.title.policyId}${TITLE_ID}`;

describe("findTitleUtxo", () => {
  it("finds the title by its policy token and reads its datum", async () => {
    const found = await findTitleUtxo(reader([titleUtxo(titlePledged)]), TITLE_ID);
    expect(found).toMatchObject({
      titleId: TITLE_ID,
      unit,
      ref: TITLE_REF,
      lovelace: 3_000_000n,
      datum: titlePledged,
    });
    expect(found.utxo.output.address).toBe(contracts.title.address);
  });

  it("asks the provider for the token, not for the address alone", async () => {
    const chain = new FakeChain([titleUtxo(titleActive)]);
    const asked: [string, string | undefined][] = [];
    const provider = {
      fetchAddressUTxOs: (address: string, asset?: string) => {
        asked.push([address, asset]);
        return chain.fetchAddressUTxOs(address, asset);
      },
    };
    await findTitleUtxo({ provider, deployment: contracts }, TITLE_ID);
    expect(asked).toEqual([[contracts.title.address, unit]]);
  });

  it("ignores a forged output at the title address that holds no title token", async () => {
    // Anyone can make this: the title's datum at the title's address, with only ADA.
    const forged: UTxO = {
      input: { txHash: "66".repeat(32), outputIndex: 0 },
      output: { ...titleUtxo(titlePledged).output, amount: [{ unit: "lovelace", quantity: "3000000" }] },
    };
    // A provider that does not filter by token still cannot pass the forgery off.
    const provider = { fetchAddressUTxOs: () => Promise.resolve([forged, titleUtxo(titleActive)]) };
    const found = await findTitleUtxo({ provider, deployment: contracts }, TITLE_ID);
    expect(found.ref).toEqual(TITLE_REF);
    expect(found.datum).toEqual(titleActive);

    const onlyForged = { fetchAddressUTxOs: () => Promise.resolve([forged]) };
    await expect(findTitleUtxo({ provider: onlyForged, deployment: contracts }, TITLE_ID)).rejects.toThrow(
      /is not on the chain/,
    );
  });

  it("ignores an output that holds another title, or a token of the same name under another policy", async () => {
    const other = titleUtxo(titleActive, {
      titleId: "77".repeat(32),
      ref: { txHash: "67".repeat(32), outputIndex: 0 },
    });
    const fake: UTxO = {
      input: { txHash: "68".repeat(32), outputIndex: 0 },
      output: {
        ...titleUtxo(titleActive).output,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: `${"ab".repeat(28)}${TITLE_ID}`, quantity: "1" },
        ],
      },
    };
    const provider = { fetchAddressUTxOs: () => Promise.resolve([other, fake]) };
    await expect(findTitleUtxo({ provider, deployment: contracts }, TITLE_ID)).rejects.toThrow(
      ChainStateError,
    );
  });

  it("ignores the token at any address but the title script's", async () => {
    const elsewhere = titleUtxo(titleActive, { address: enterpriseKeyAddress(strangerKey) });
    const provider = { fetchAddressUTxOs: () => Promise.resolve([elsewhere]) };
    await expect(findTitleUtxo({ provider, deployment: contracts }, TITLE_ID)).rejects.toThrow(
      /is not on the chain/,
    );
  });

  it("says a title is not on the chain when it was never issued or was surrendered", async () => {
    await expect(findTitleUtxo(reader([]), TITLE_ID)).rejects.toThrow(
      `title ${TITLE_ID} is not on the chain at ${contracts.title.address}`,
    );
  });

  it.each<[string, (utxo: UTxO) => UTxO[], RegExp]>([
    [
      "two outputs with the token",
      (utxo) => [utxo, { ...utxo, input: { txHash: "69".repeat(32), outputIndex: 0 } }],
      /more than one token is on the chain/,
    ],
    [
      "an output with two of the token",
      (utxo) => [
        {
          ...utxo,
          output: {
            ...utxo.output,
            amount: [
              { unit: "lovelace", quantity: "3000000" },
              { unit, quantity: "2" },
            ],
          },
        },
      ],
      /more than one token is on the chain/,
    ],
    [
      "an output with a junk token beside the title",
      (utxo) => [
        {
          ...utxo,
          output: {
            ...utxo.output,
            amount: [...utxo.output.amount, { unit: `${"ab".repeat(28)}01`, quantity: "5" }],
          },
        },
      ],
      /holds another token beside it/,
    ],
    [
      "an output without a datum",
      (utxo) => [{ input: utxo.input, output: { address: utxo.output.address, amount: utxo.output.amount } }],
      /has no inline datum/,
    ],
    [
      "an output with a datum hash only",
      (utxo) => [
        {
          input: utxo.input,
          output: { address: utxo.output.address, amount: utxo.output.amount, dataHash: "ab".repeat(32) },
        },
      ],
      /has no inline datum/,
    ],
    [
      "a datum that is the registry's",
      (utxo) => [
        { ...utxo, output: { ...utxo.output, plutusData: toCbor(encodeRegistryDatum(registryDatum)) } },
      ],
      /its datum cannot be read \(TitleDatum: expected 6 fields, got 5\)/,
    ],
    [
      "a datum that is not Plutus data",
      (utxo) => [{ ...utxo, output: { ...utxo.output, plutusData: "f5" } }],
      /its datum cannot be read/,
    ],
    [
      "a datum whose holder is not 28 bytes",
      (utxo) => [
        {
          ...utxo,
          output: {
            ...utxo.output,
            plutusData: (utxo.output.plutusData ?? "").replace(
              `581c${titleActive.holder}`,
              `581b${titleActive.holder.slice(2)}`,
            ),
          },
        },
      ],
      /its datum cannot be read \(holder: expected 28 bytes, got 27\)/,
    ],
  ])("refuses %s", async (_, alter, message) => {
    const utxos = alter(titleUtxo(titleActive));
    await expect(findTitleUtxo(reader(utxos), TITLE_ID)).rejects.toThrow(ChainStateError);
    await expect(findTitleUtxo(reader(utxos), TITLE_ID)).rejects.toThrow(message);
  });

  it.each(["", "abc", "AB".repeat(32), "ab".repeat(31), "ab".repeat(33), `${"ab".repeat(31)}zz`])(
    "refuses %j as a title ID without asking the chain",
    async (titleId) => {
      const chain = new FakeChain([]);
      await expect(findTitleUtxo({ provider: chain, deployment: contracts }, titleId)).rejects.toThrow(
        /a title ID is 64 hexadecimal characters in lower case/,
      );
      expect(chain.calls).toEqual([]);
    },
  );
});

describe("findRegistryUtxo", () => {
  it("finds the registry by its auth NFT and reads its datum", async () => {
    const found = await findRegistryUtxo(reader([registryUtxo()]));
    expect(found.datum).toEqual(registryDatum);
    expect(found.ref).toEqual({ txHash: "b2".repeat(31) + "00", outputIndex: 0 });
  });

  it("ignores a copy of the registry without the NFT", async () => {
    const real = registryUtxo();
    const copy: UTxO = {
      input: { txHash: "6a".repeat(32), outputIndex: 0 },
      output: {
        address: contracts.registry.address,
        amount: [{ unit: "lovelace", quantity: "5000000" }],
        plutusData: toCbor(encodeRegistryDatum({ ...registryDatum, admins: [strangerKey], threshold: 1 })),
      },
    };
    const both = { fetchAddressUTxOs: () => Promise.resolve([copy, real]) };
    expect((await findRegistryUtxo({ provider: both, deployment: contracts })).datum).toEqual(registryDatum);
    const copyOnly = { fetchAddressUTxOs: () => Promise.resolve([copy]) };
    await expect(findRegistryUtxo({ provider: copyOnly, deployment: contracts })).rejects.toThrow(
      /the registry is not on the chain/,
    );
  });

  it("asks for the auth NFT at the registry address", async () => {
    const asked: [string, string | undefined][] = [];
    const provider = {
      fetchAddressUTxOs: (address: string, asset?: string) => {
        asked.push([address, asset]);
        return Promise.resolve([registryUtxo()]);
      },
    };
    await findRegistryUtxo({ provider, deployment: contracts });
    expect(asked).toEqual([
      [contracts.registry.address, `${contracts.registry.policyId}${REGISTRY_ASSET_NAME}`],
    ]);
  });

  it("refuses a registry whose datum cannot be read", async () => {
    const real = registryUtxo();
    const broken = { ...real, output: { ...real.output, plutusData: "d87980" } };
    await expect(findRegistryUtxo(reader([broken]))).rejects.toThrow(
      /the registry: its datum cannot be read \(RegistryDatum: expected 5 fields, got 0\)/,
    );
  });
});
