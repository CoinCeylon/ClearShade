/*
 * A chain in memory for the smoke-run tests, and test keys that can really sign.
 *
 * The validators are the real ones: plutus.json with a made-up seed applied, so the registry,
 * tUSD-D and title scripts here are the compiled scripts with other parameters than Preprod's,
 * and Mesh evaluates every transaction against them on this machine. The chain holds what a test
 * puts in it, records what is submitted, and puts a transaction "in a block" when it is waited
 * for (or when the test says so). Nothing is sent anywhere.
 *
 * TEST VALUES ONLY. The keys are Ed25519 keys made here from constants (32 equal seed bytes).
 * They protect nothing, hold no funds on any network and must never be used outside these tests.
 */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";

import {
  applyParams,
  bytes,
  DEPOSIT_ASSET_NAME,
  deployedContracts,
  encodeRegistryDatum,
  enterpriseKeyAddress,
  enterpriseScriptAddress,
  loadBlueprint,
  outputReference,
  PREPROD_SLOT_CONFIG,
  readTransaction,
  REGISTRY_ASSET_NAME,
  slotToPosixMs,
  toCbor,
  type Deployment,
  type RegistryDatum,
} from "@clearshade/cardano";
import {
  core,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  resolveScriptRef,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  type TransactionInfo,
  type UTxO,
} from "@meshsdk/core";

import type { Parties, SmokeEnv, SmokeParty } from "../src/lib/smoke.js";
import type { Progress, ProgressStore } from "../src/lib/smoke-progress.js";

// --- Test keys ----------------------------------------------------------------------------------

export type TestKey = SmokeParty & {
  /** Every transaction this key was asked to sign, in order. */
  signed: string[];
};

/** The test key whose seed is 32 bytes of `seedByte`, as a party at its enterprise address. */
export function testKey(seedByte: number): TestKey {
  // An Ed25519 private key in the form Node reads: a fixed 16-byte header, then the 32 seed bytes.
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seedByte)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex");
  const keyHash = String(core.Ed25519PublicKey.fromHex(core.Ed25519PublicKeyHex(publicKey)).hash().hex());
  const signed: string[] = [];
  return {
    address: enterpriseKeyAddress(keyHash),
    keyHash,
    signed,
    signTx: (txHex) => {
      signed.push(txHex);
      const tx = core.Transaction.fromCbor(core.TxCBOR(txHex));
      const signature = sign(null, Buffer.from(String(tx.getId()), "hex"), privateKey).toString("hex");
      const witnessSet = tx.witnessSet();
      const existing = (witnessSet.vkeys()?.toCore() ?? []).map(([key, made]): [string, string] => [
        String(key),
        String(made),
      ]);
      witnessSet.setVkeys(
        core.CborSet.fromCore(
          [...existing, [publicKey, signature]] as Parameters<typeof core.VkeyWitness.fromCore>[0][],
          (witness) => core.VkeyWitness.fromCore(witness),
        ),
      );
      tx.setWitnessSet(witnessSet);
      return Promise.resolve(String(tx.toCbor()));
    },
  };
}

export type TestParties = { [Name in keyof Parties]: TestKey };

/** A fresh set of parties: the same keys every time, with nothing signed yet. */
export const testParties = (): TestParties => ({
  feeSponsor: testKey(0x21),
  carrier: testKey(0x22),
  bank: testKey(0x23),
  exporter: testKey(0x24),
  lender: testKey(0x25),
  importer: testKey(0x26),
});

// --- The deployment -----------------------------------------------------------------------------

export const blueprint = loadBlueprint();

const txId = (byte: string, last: number) => `${byte.repeat(31)}${last.toString(16).padStart(2, "0")}`;

const REGISTRY_SEED = { txHash: "5e".repeat(32), outputIndex: 0 };
const registryScript = applyParams(blueprint, "registry", [
  outputReference(REGISTRY_SEED.txHash, REGISTRY_SEED.outputIndex),
]);
const depositScript = applyParams(blueprint, "deposit", [bytes(registryScript.hash)]);
const titleScript = applyParams(blueprint, "title", [bytes(registryScript.hash), bytes(depositScript.hash)]);
const alwaysFail = applyParams(blueprint, "always_fail");
const lockAddress = enterpriseScriptAddress(alwaysFail.code, 0);

const TITLE_REFERENCE = { txHash: txId("a1", 1), outputIndex: 0 };
const REGISTRY_REFERENCE = { txHash: txId("a1", 2), outputIndex: 0 };
const DEPOSIT_REFERENCE = { txHash: txId("a1", 3), outputIndex: 0 };

/** A deployment file as the deploy script would write it for this chain, title included. */
export const deployment: Deployment = {
  network: "preprod",
  networkId: 0,
  aiken: "1.1.24",
  traceLevel: "silent",
  alwaysFail: { scriptHash: alwaysFail.hash, address: lockAddress },
  registry: {
    seed: REGISTRY_SEED,
    scriptHash: registryScript.hash,
    policyId: registryScript.hash,
    address: enterpriseScriptAddress(registryScript.code, 0),
    assetName: REGISTRY_ASSET_NAME,
    blueprintHash: registryScript.blueprintHash,
    bootstrapTx: txId("b0", 0),
    referenceScript: REGISTRY_REFERENCE,
  },
  deposit: {
    params: [registryScript.hash],
    scriptHash: depositScript.hash,
    policyId: depositScript.hash,
    assetName: DEPOSIT_ASSET_NAME,
    blueprintHash: depositScript.blueprintHash,
    referenceScript: DEPOSIT_REFERENCE,
  },
  title: {
    params: [registryScript.hash, depositScript.hash],
    scriptHash: titleScript.hash,
    policyId: titleScript.hash,
    address: enterpriseScriptAddress(titleScript.code, 0),
    blueprintHash: titleScript.blueprintHash,
    referenceScript: TITLE_REFERENCE,
  },
};

export const contracts = deployedContracts(blueprint, deployment);
export const TUSD = `${contracts.deposit.policyId}${contracts.deposit.assetName}`;

/** Thu 10 Dec 2026 12:00:00 UTC, as a Preprod slot: where the tip of this chain starts. */
export const TIP = 86_400 + (1_796_904_000 - 1_655_769_600);

const adaOf = (lovelace: bigint) => [{ unit: "lovelace", quantity: lovelace.toString() }];

let made = 0;
/** An ADA-only output at an address, under a made-up transaction ID of its own. */
export function adaUtxo(address: string, lovelace: bigint): UTxO {
  made += 1;
  return {
    input: { txHash: txId("f0", made % 256), outputIndex: made },
    output: { address, amount: adaOf(lovelace) },
  };
}

const referenceUtxo = (ref: typeof TITLE_REFERENCE, script: { code: string; hash: string }): UTxO => ({
  input: ref,
  output: {
    address: lockAddress,
    amount: adaOf(20_000_000n),
    scriptRef: resolveScriptRef({ code: script.code, version: "V3" }),
    scriptHash: script.hash,
  },
});

function registryUtxo(datum: RegistryDatum): UTxO {
  return {
    input: { txHash: txId("b2", 0), outputIndex: 0 },
    output: {
      address: contracts.registry.address,
      amount: [
        ...adaOf(5_000_000n),
        { unit: `${contracts.registry.policyId}${REGISTRY_ASSET_NAME}`, quantity: "1" },
      ],
      plutusData: toCbor(encodeRegistryDatum(datum)),
    },
  };
}

// --- The chain ----------------------------------------------------------------------------------

/** A chain reader, submitter and listener over a list of outputs held in memory. */
export class MemoryChain implements IFetcher, ISubmitter {
  parameters: Protocol = DEFAULT_PROTOCOL_PARAMETERS;
  tip = TIP;
  /** Every transaction given to `submitTx`, in order. */
  readonly submitted: string[] = [];
  /** The hashes of the transactions that are in a block. */
  readonly inBlock = new Set<string>();
  /** Whether a submitted transaction gets into a block when it is waited for. */
  confirms = true;
  private readonly pending = new Map<string, string>();

  constructor(public utxos: UTxO[]) {}

  private unused(method: string): never {
    throw new Error(`the smoke run does not call ${method}`);
  }

  tipSlot(): Promise<number> {
    return Promise.resolve(this.tip);
  }
  fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return Promise.resolve(
      this.utxos.filter(
        (utxo) =>
          utxo.output.address === address &&
          (asset === undefined || utxo.output.amount.some((held) => held.unit === asset)),
      ),
    );
  }
  fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return Promise.resolve(
      this.utxos.filter(
        (utxo) => utxo.input.txHash === hash && (index === undefined || utxo.input.outputIndex === index),
      ),
    );
  }
  fetchProtocolParameters(): Promise<Protocol> {
    return Promise.resolve(this.parameters);
  }
  fetchCostModels(): Promise<number[][]> {
    return Promise.resolve([
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ]);
  }
  /** Answers for a transaction that is in a block, and fails for any other, as a provider does. */
  fetchTxInfo(hash: string): Promise<TransactionInfo> {
    return this.inBlock.has(hash)
      ? Promise.resolve({ hash } as TransactionInfo)
      : Promise.reject(new Error(`transaction ${hash} was not found`));
  }

  submitTx(tx: string): Promise<string> {
    const { txHash } = readTransaction(tx);
    this.submitted.push(tx);
    this.pending.set(txHash, tx);
    return Promise.resolve(txHash);
  }

  /** Puts a submitted transaction in a block: its inputs are gone and its outputs are there. */
  land(txHash: string): void {
    const tx = this.pending.get(txHash);
    if (!tx) throw new Error(`${txHash} was not submitted, or is in a block already`);
    const view = readTransaction(tx);
    const spent = (utxo: UTxO) =>
      view.inputs.some(
        (input) => input.txHash === utxo.input.txHash && input.outputIndex === utxo.input.outputIndex,
      );
    const outputs: UTxO[] = view.outputs.map((output, outputIndex) => ({
      input: { txHash: view.txHash, outputIndex },
      output: {
        address: output.address,
        amount: [
          ...adaOf(output.lovelace),
          ...Object.entries(output.assets).map(([unit, quantity]) => ({
            unit,
            quantity: quantity.toString(),
          })),
        ],
        ...(output.inlineDatum === null ? {} : { plutusData: output.inlineDatum }),
      },
    }));
    this.utxos = [...this.utxos.filter((utxo) => !spent(utxo)), ...outputs];
    this.pending.delete(txHash);
    this.inBlock.add(txHash);
  }

  /** Drops a submitted transaction that never got into a block. */
  drop(txHash: string): void {
    this.pending.delete(txHash);
  }

  onTxConfirmed(txHash: string, callback: () => void): void {
    setTimeout(() => {
      if (this.inBlock.has(txHash)) return callback();
      if (!this.confirms || !this.pending.has(txHash)) return;
      this.land(txHash);
      callback();
    }, 0);
  }

  fetchAccountInfo = () => this.unused("fetchAccountInfo");
  fetchAddressTxs = () => this.unused("fetchAddressTxs");
  fetchAssetAddresses = () => this.unused("fetchAssetAddresses");
  fetchAssetMetadata = () => this.unused("fetchAssetMetadata");
  fetchBlockInfo = () => this.unused("fetchBlockInfo");
  fetchCollectionAssets = () => this.unused("fetchCollectionAssets");
  fetchGovernanceProposal = () => this.unused("fetchGovernanceProposal");
  get = () => this.unused("get");
}

/** Progress kept in memory, parsed on the way in and out as the file's is. */
export function memoryStore(): ProgressStore & { current: () => Progress | null; writes: number } {
  let text: string | null = null;
  const store = {
    writes: 0,
    read: () => (text === null ? null : (JSON.parse(text) as Progress)),
    write: (progress: Progress) => {
      store.writes += 1;
      text = JSON.stringify(progress);
    },
    current: () => store.read(),
  };
  return store;
}

export type World = {
  chain: MemoryChain;
  parties: TestParties;
  env: SmokeEnv;
  /** Every line the run logged. */
  lines: string[];
};

/**
 * A chain with the scripts, the registry and funded payers, and a smoke-run environment over it.
 * Waiting costs no real time: a sleep moves the chain's tip on by as many seconds.
 */
export function world(
  options: {
    registry?: Partial<RegistryDatum>;
    /** The fee sponsor's ADA-only outputs, in lovelace. */
    sponsor?: bigint[];
    /** The importer's ADA-only outputs, in lovelace. */
    importer?: bigint[];
    progress?: ProgressStore;
  } = {},
): World {
  const parties = testParties();
  const registry: RegistryDatum = {
    version: 1,
    carriers: [{ keyHash: parties.carrier.keyHash, code: "DEMO" }],
    banks: [parties.bank.keyHash],
    admins: ["ad".repeat(27) + "11", "ad".repeat(27) + "12", "ad".repeat(27) + "13"],
    threshold: 2,
    ...options.registry,
  };
  const chain = new MemoryChain([
    referenceUtxo(TITLE_REFERENCE, titleScript),
    referenceUtxo(DEPOSIT_REFERENCE, depositScript),
    registryUtxo(registry),
    ...(options.sponsor ?? [80_000_000n, 80_000_000n, 6_000_000n]).map((lovelace) =>
      adaUtxo(parties.feeSponsor.address, lovelace),
    ),
    ...(options.importer ?? [40_000_000n, 6_000_000n]).map((lovelace) =>
      adaUtxo(parties.importer.address, lovelace),
    ),
  ]);
  const lines: string[] = [];
  const env: SmokeEnv = {
    network: "preprod",
    contracts,
    provider: chain,
    listener: chain,
    slotConfig: PREPROD_SLOT_CONFIG,
    parties,
    progress: options.progress ?? memoryStore(),
    log: (line) => lines.push(line),
    // The clock is the chain's own: the start of its tip slot.
    now: () => new Date(Number(slotToPosixMs(chain.tip, PREPROD_SLOT_CONFIG))),
    sleep: (ms) => {
      chain.tip += Math.ceil(ms / 1000);
      return Promise.resolve();
    },
    pollMs: 30_000,
  };
  return { chain, parties, env, lines };
}
