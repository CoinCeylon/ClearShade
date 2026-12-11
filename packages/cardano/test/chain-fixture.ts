import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  resolveScriptRef,
  type IEvaluator,
  type IFetcher,
  type Protocol,
  type UTxO,
} from "@meshsdk/core";

import {
  applyParams,
  buildIssue,
  buildTransfer,
  bytes,
  DEPOSIT_ASSET_NAME,
  deployedContracts,
  encodeRegistryDatum,
  encodeTitleDatum,
  enterpriseKeyAddress,
  enterpriseScriptAddress,
  loadBlueprint,
  outputReference,
  PREPROD_SLOT_CONFIG,
  readTransaction,
  REGISTRY_ASSET_NAME,
  TITLE_LOVELACE,
  titleAssetName,
  toCbor,
  type BuildContext,
  type ChainProvider,
  type Deployment,
  type OutputReference,
  type Payer,
  type RegistryDatum,
  type TitleDatum,
} from "../src/index.js";
import { bankC, carrier, registryDatum as fixtureRegistry } from "./fixtures.js";

/*
 * A chain that exists only in memory, for testing the builders without a network.
 *
 * The validators are the real ones: plutus.json with a made-up seed applied, so the registry,
 * tUSD-D and title scripts here are the compiled scripts with other parameters than Preprod's.
 * Mesh evaluates them on this machine. Every key hash, transaction ID and address is made up from
 * constants; no private key exists for any of them, and nothing here can sign.
 */

const blueprint = loadBlueprint();

/** The made-up output the registry of this chain was bootstrapped from. */
const REGISTRY_SEED: OutputReference = { txHash: "5e".repeat(32), outputIndex: 0 };

const registryScript = applyParams(blueprint, "registry", [
  outputReference(REGISTRY_SEED.txHash, REGISTRY_SEED.outputIndex),
]);
const depositScript = applyParams(blueprint, "deposit", [bytes(registryScript.hash)]);
const titleScript = applyParams(blueprint, "title", [bytes(registryScript.hash), bytes(depositScript.hash)]);
const alwaysFail = applyParams(blueprint, "always_fail");

const lockAddress = enterpriseScriptAddress(alwaysFail.code, 0);
const txId = (byte: string, last: number) => `${byte.repeat(31)}${last.toString(16).padStart(2, "0")}`;

/** Where each script sits as a reference script, at the always-fail address. */
const TITLE_REFERENCE: OutputReference = { txHash: txId("a1", 1), outputIndex: 0 };
const REGISTRY_REFERENCE: OutputReference = { txHash: txId("a1", 2), outputIndex: 0 };
const DEPOSIT_REFERENCE: OutputReference = { txHash: txId("a1", 3), outputIndex: 0 };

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

/** The contracts of this chain, through the same check a service runs at start-up. */
export const contracts = deployedContracts(blueprint, deployment);
export { blueprint };

export const TUSD = `${contracts.deposit.policyId}${contracts.deposit.assetName}`;

/** Thu 10 Dec 2026 12:00:00 UTC, as a Preprod slot: where the tip of this chain stands. */
export const TIP = 86_400 + (1_796_904_000 - 1_655_769_600);

/** The fee sponsor's key hash and one more key that is in nobody's role. */
export const sponsorKey = `5b${"00".repeat(26)}0f`;
export const strangerKey = `57${"00".repeat(26)}99`;

const ada = (lovelace: bigint) => [{ unit: "lovelace", quantity: lovelace.toString() }];

export function adaUtxo(address: string, lovelace: bigint, id: string): UTxO {
  return { input: { txHash: id, outputIndex: 0 }, output: { address, amount: ada(lovelace) } };
}

/** The output that holds the tUSD-D policy as a reference script. */
export const depositReferenceUtxo: UTxO = {
  input: DEPOSIT_REFERENCE,
  output: {
    address: lockAddress,
    amount: ada(10_000_000n),
    scriptRef: resolveScriptRef({ code: depositScript.code, version: "V3" }),
    scriptHash: depositScript.hash,
  },
};

/** The output that holds the title script as a reference script. */
export const titleReferenceUtxo: UTxO = {
  input: TITLE_REFERENCE,
  output: {
    address: lockAddress,
    amount: ada(20_000_000n),
    scriptRef: resolveScriptRef({ code: titleScript.code, version: "V3" }),
    scriptHash: titleScript.hash,
  },
};

export function registryUtxo(datum: RegistryDatum = fixtureRegistry): UTxO {
  return {
    input: { txHash: txId("b2", 0), outputIndex: 0 },
    output: {
      address: contracts.registry.address,
      amount: [
        ...ada(5_000_000n),
        { unit: `${contracts.registry.policyId}${REGISTRY_ASSET_NAME}`, quantity: "1" },
      ],
      plutusData: toCbor(encodeRegistryDatum(datum)),
    },
  };
}

/** The title every spend test starts from: this name, at this output. */
export const TITLE_SEED: OutputReference = { txHash: txId("5d", 7), outputIndex: 2 };
export const TITLE_ID = titleAssetName(TITLE_SEED);
export const TITLE_REF: OutputReference = { txHash: txId("c3", 0), outputIndex: 1 };

export function titleUtxo(
  datum: TitleDatum,
  options: { lovelace?: bigint; ref?: OutputReference; titleId?: string; address?: string } = {},
): UTxO {
  return {
    input: options.ref ?? TITLE_REF,
    output: {
      address: options.address ?? contracts.title.address,
      amount: [
        ...ada(options.lovelace ?? TITLE_LOVELACE),
        { unit: `${contracts.title.policyId}${options.titleId ?? TITLE_ID}`, quantity: "1" },
      ],
      plutusData: toCbor(encodeTitleDatum(datum)),
    },
  };
}

/** A chain reader over a fixed list of outputs. It records every read it is asked for. */
export class FakeChain implements IFetcher {
  readonly calls: string[] = [];
  parameters: Protocol = DEFAULT_PROTOCOL_PARAMETERS;
  tip = TIP;

  constructor(public utxos: UTxO[]) {}

  private unused(method: string): never {
    throw new Error(`the builders do not call ${method}`);
  }

  tipSlot(): Promise<number> {
    this.calls.push("tipSlot");
    return Promise.resolve(this.tip);
  }
  fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    this.calls.push("fetchAddressUTxOs");
    return Promise.resolve(
      this.utxos.filter(
        (utxo) =>
          utxo.output.address === address &&
          (asset === undefined || utxo.output.amount.some((held) => held.unit === asset)),
      ),
    );
  }
  fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    this.calls.push("fetchUTxOs");
    return Promise.resolve(
      this.utxos.filter(
        (utxo) => utxo.input.txHash === hash && (index === undefined || utxo.input.outputIndex === index),
      ),
    );
  }
  fetchProtocolParameters(): Promise<Protocol> {
    this.calls.push("fetchProtocolParameters");
    return Promise.resolve(this.parameters);
  }
  fetchCostModels(): Promise<number[][]> {
    this.calls.push("fetchCostModels");
    return Promise.resolve([
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ]);
  }
  fetchAccountInfo = () => this.unused("fetchAccountInfo");
  fetchAddressTxs = () => this.unused("fetchAddressTxs");
  fetchAssetAddresses = () => this.unused("fetchAssetAddresses");
  fetchAssetMetadata = () => this.unused("fetchAssetMetadata");
  fetchBlockInfo = () => this.unused("fetchBlockInfo");
  fetchCollectionAssets = () => this.unused("fetchCollectionAssets");
  fetchTxInfo = () => this.unused("fetchTxInfo");
  fetchGovernanceProposal = () => this.unused("fetchGovernanceProposal");
  get = () => this.unused("get");
}

export type Scene = {
  chain: FakeChain;
  ctx: BuildContext;
  sponsorUtxos: UTxO[];
  sponsorCollateral: UTxO;
};

/**
 * A chain holding the reference script, the registry, the given title (if any) and the fee
 * sponsor's outputs, and a build context whose sponsor has reserved those outputs.
 */
export function scene(
  options: {
    title?: UTxO;
    registry?: RegistryDatum | null;
    evaluator?: IEvaluator;
    extra?: UTxO[];
    /** The service's DEMO_MODE; left out as in a service that never set it. */
    demoMode?: boolean;
    /** Another fee sponsor key than the made-up one: a test key that can really sign. */
    sponsorKeyHash?: string;
  } = {},
): Scene {
  const sponsorKeyHash = options.sponsorKeyHash ?? sponsorKey;
  const sponsorAddress = enterpriseKeyAddress(sponsorKeyHash);
  const sponsorUtxos = [
    adaUtxo(sponsorAddress, 50_000_000n, txId("f0", 1)),
    adaUtxo(sponsorAddress, 50_000_000n, txId("f0", 2)),
  ];
  const sponsorCollateral = adaUtxo(sponsorAddress, 5_000_000n, txId("f0", 9));
  const chain = new FakeChain([
    titleReferenceUtxo,
    depositReferenceUtxo,
    ...(options.registry === null ? [] : [registryUtxo(options.registry)]),
    ...(options.title ? [options.title] : []),
    ...sponsorUtxos,
    sponsorCollateral,
    ...(options.extra ?? []),
  ]);
  const provider: ChainProvider = chain;
  const ctx: BuildContext = {
    network: "preprod",
    deployment: contracts,
    provider,
    slotConfig: PREPROD_SLOT_CONFIG,
    sponsor: {
      address: sponsorAddress,
      keyHash: sponsorKeyHash,
      utxos: sponsorUtxos,
      collateral: sponsorCollateral,
    },
    ...(options.evaluator ? { evaluator: options.evaluator } : {}),
    ...(options.demoMode === undefined ? {} : { demoMode: options.demoMode }),
  };
  return { chain, ctx, sponsorUtxos, sponsorCollateral };
}

/**
 * Applies a built transaction to the chain in memory, as if it had been signed and had landed:
 * the outputs it spends are gone, and its own outputs are there, under its transaction ID. The
 * next transaction of a life cycle is then built from what this one left.
 */
export function settle(chain: FakeChain, unsignedTx: string): void {
  const view = readTransaction(unsignedTx);
  const spent = (utxo: UTxO) =>
    view.inputs.some(
      (input) => input.txHash === utxo.input.txHash && input.outputIndex === utxo.input.outputIndex,
    );
  const made: UTxO[] = view.outputs.map((output, outputIndex) => ({
    input: { txHash: view.txHash, outputIndex },
    output: {
      address: output.address,
      amount: [
        { unit: "lovelace", quantity: output.lovelace.toString() },
        ...Object.entries(output.assets).map(([unit, quantity]) => ({ unit, quantity: quantity.toString() })),
      ],
      ...(output.inlineDatum === null ? {} : { plutusData: output.inlineDatum }),
    },
  }));
  chain.utxos = [...chain.utxos.filter((utxo) => !spent(utxo)), ...made];
}

/** The outputs at `address` now, apart from the one kept as collateral. */
export function reserved(chain: FakeChain, address: string, collateral: UTxO): UTxO[] {
  return chain.utxos.filter(
    (utxo) =>
      utxo.output.address === address &&
      !(
        utxo.input.txHash === collateral.input.txHash &&
        utxo.input.outputIndex === collateral.input.outputIndex
      ),
  );
}

/**
 * How long a test that walks a whole life cycle may take. Each builds and evaluates four to
 * seven transactions, 0.15 to 0.5 s on this machine when it is idle; the limit leaves room for a
 * slow CI runner.
 */
export const LIFE_CYCLE_LIMIT_MS = 60_000;

/**
 * How long a test file's one-time set-up may take. The first transaction built in a process
 * costs several times what later ones do: Mesh sets up its builder (about 0.2 s alone) and, on
 * the first local evaluation, its script evaluator with the cost models (about 0.2 s more).
 * Alone that is under half a second; on a machine busy with other builds it has passed the five
 * seconds a single test gets. So each file that builds transactions pays it once here, in a
 * `beforeAll` with this limit of its own, and no test carries it.
 */
export const SET_UP_LIMIT_MS = 60_000;

/**
 * Builds and evaluates a spend and a mint and throws them away: the one-time cost, paid up front
 * for both kinds of script.
 */
export async function warmUpBuilders(): Promise<void> {
  const warm = scene({
    title: titleUtxo({
      version: 1n,
      carrier,
      blCommitment: "b1".repeat(32),
      docCommitment: "d0".repeat(32),
      holder: strangerKey,
      status: { kind: "Active" },
    }),
  });
  await buildTransfer(warm.ctx, { titleId: TITLE_ID, newHolder: sponsorKey });
  await buildIssue(scene().ctx, {
    carrier,
    holder: strangerKey,
    blCommitment: "b1".repeat(32),
    docCommitment: "d0".repeat(32),
  });
}

/** An importer's wallet: ADA, tUSD-D and a collateral output at one key address. */
export function payerWallet(keyHash: string, tusd: bigint): Payer {
  const address = enterpriseKeyAddress(keyHash);
  return {
    address,
    utxos: [
      adaUtxo(address, 40_000_000n, txId("e0", 1)),
      {
        input: { txHash: txId("e0", 2), outputIndex: 0 },
        output: { address, amount: [...ada(4_000_000n), { unit: TUSD, quantity: tusd.toString() }] },
      },
    ],
    collateral: adaUtxo(address, 5_000_000n, txId("e0", 9)),
  };
}

export { bankC, carrier };
