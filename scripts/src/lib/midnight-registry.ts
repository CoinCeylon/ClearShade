import { resolve } from "node:path";

import {
  Contract,
  ledger,
  witnesses,
  type Ledger,
  type RegistryPrivateState,
} from "@clearshade/financing-registry";
import { deployContract, submitCallTx } from "@midnightntwrk/midnight-js-contracts";
import { httpClientProofProvider } from "@midnightntwrk/midnight-js-http-client-proof-provider";
import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import { NodeZkConfigProvider } from "@midnightntwrk/midnight-js-node-zk-config-provider";
import {
  type CoinPublicKey,
  type EncPublicKey,
  type FinalizedTransaction,
  type PreBinding,
  type Proof,
  type SignatureEnabled,
  Transaction,
  ZswapSecretKeys,
} from "@midnightntwrk/midnight-js-protocol/v9";
import { CompiledContract } from "@midnightntwrk/midnight-js-protocol/v9/compact-js";
import { ContractState } from "@midnightntwrk/midnight-js-protocol/v9/compact-runtime";
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type Ledger9WalletProvider,
  LedgerTransaction,
  type MidnightProviders,
  type TransactionAnswer,
} from "@midnightntwrk/midnight-js-types";
import { ttlOneHour } from "@midnightntwrk/midnight-js-utils";
import { inMemoryPrivateStateProvider } from "@midnightntwrk/testkit-js";
import { DefaultForkSchedule, ProtocolVersion, WalletTransaction } from "@midnightntwrk/wallet-sdk";
import * as Rx from "rxjs";

import { ROOT } from "./env.js";
import { formatDust, minimumDust, type NetworkConfig, openAndSync, type Wallet } from "./midnight-wallet.js";
import type { RegistryCall, RegistryChain, TxInfo } from "./registry-flows.js";

/*
 * The financing_registry contract reached through Midnight.js 6.0.0 (#12, step 8). The provider
 * setup, the wallet provider and the calls follow midnightntwrk/midnight-examples at commit
 * e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc: examples/voting/src/providers.ts, src/wallet.ts
 * (MidnightWalletProvider), scripts/deploy.ts and scripts/cli.ts. #29 moves this into
 * packages/midnight.
 *
 * Private state is kept in memory, as the voting example's command line does: each call sets
 * the private state of the party it acts for, and nothing outlives the process. That suits the
 * local network, whose chain is thrown away. A deployment that must be maintained later (#27,
 * Preview) needs the encrypted level store instead, because the contract's signing key lives in
 * the private-state provider and nowhere else.
 */

/** The compiled output the proof server and the node are given: keys, ZKIR and the manifest. */
export const MANAGED_DIR = resolve(ROOT, "contracts/midnight/managed/financing_registry");

const PRIVATE_STATE_ID = "clearshade-financing-registry";

type RegistryContract = Contract<RegistryPrivateState>;
type RegistryCircuit = RegistryCall["circuit"];

const compiledRegistry = CompiledContract.make<RegistryContract>("FinancingRegistry", Contract).pipe(
  CompiledContract.withWitnesses(witnesses),
  CompiledContract.withCompiledFileAssets(MANAGED_DIR),
);

type UnboundTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/** The wallet as Midnight.js wants it: balances a proven transaction, signs it and submits it. */
function walletProvider(wallet: Wallet): Ledger9WalletProvider & {
  submitTx(tx: LedgerTransaction<"Finalized", "v9">): Promise<string>;
} {
  const keys = ZswapSecretKeys.fromSeed(wallet.seeds.shielded);
  const activeProtocolVersion = async () =>
    (await Rx.firstValueFrom(wallet.facade.state())).activeProtocolVersion;

  return {
    getCoinPublicKey: (): CoinPublicKey => keys.coinPublicKey,
    getEncryptionPublicKey: (): EncPublicKey => keys.encryptionPublicKey,

    async balanceTx(
      handle: LedgerTransaction<"Unbound">,
      ttl: Date = ttlOneHour(),
    ): Promise<TransactionAnswer> {
      if (handle.era !== "v9") throw new Error(`expected a ledger 9 transaction, got ${handle.era}`);
      const tx: UnboundTransaction = Transaction.deserialize(
        "signature",
        "proof",
        "pre-binding",
        handle.serialize(),
      );
      const active = await activeProtocolVersion();
      const recipe = await wallet.facade.balanceUnboundTransaction(
        WalletTransaction.adopt("Unbound", tx, active),
        { ttl },
      );
      // Balancing can add unshielded inputs, which need the keystore's signatures.
      const signed = await wallet.facade.signRecipe(recipe, (payload) =>
        wallet.keystore.signDataAsync(payload),
      );
      const finalized = await wallet.facade.finalizeRecipe(signed);
      const accepted = ProtocolVersion.epochOf(active, DefaultForkSchedule.v9);
      const unwrapped = WalletTransaction.unwrapWithin<FinalizedTransaction>(finalized, accepted);
      if (unwrapped._tag === "Left") throw unwrapped.left;
      return unwrapped.right;
    },

    async submitTx(tx: LedgerTransaction<"Finalized", "v9">): Promise<string> {
      const finalized: FinalizedTransaction = Transaction.deserialize(
        "signature",
        "proof",
        "binding",
        tx.serialize(),
      );
      const active = await activeProtocolVersion();
      return String(
        await wallet.facade.submitTransaction(WalletTransaction.adopt("Finalized", finalized, active)),
      );
    },
  };
}

type RegistryProviders = MidnightProviders<RegistryCircuit, typeof PRIVATE_STATE_ID, RegistryPrivateState>;

/** The providers for one wallet. The proof server must be local: it sees the private state. */
function buildProviders(wallet: Wallet, config: NetworkConfig): RegistryProviders {
  const provider = walletProvider(wallet);
  const zkConfigProvider = new NodeZkConfigProvider<RegistryCircuit>(MANAGED_DIR);
  return {
    privateStateProvider: inMemoryPrivateStateProvider<typeof PRIVATE_STATE_ID, RegistryPrivateState>(),
    publicDataProvider: indexerPublicDataProvider(config.indexer, config.indexerWS),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(config.proofServer, zkConfigProvider),
    walletProvider: createLedger9WalletProvider(provider),
    midnightProvider: createLedger9MidnightProvider((tx) => provider.submitTx(tx)),
    config: { networkId: config.networkId, ttlSeconds: 3_600 },
  };
}

/** The indexer's latest block time. It reports milliseconds (the voting example's `chainNow`). */
export async function latestBlockTimestamp(indexer: string): Promise<number> {
  const response = await fetch(indexer, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ block { timestamp } }" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`the indexer answered ${response.status} to the latest-block query`);
  const body = (await response.json()) as { data?: { block?: { timestamp?: unknown } | null } };
  const timestamp = body.data?.block?.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0)
    throw new Error("the indexer gave no block time for the latest block");
  return timestamp;
}

/** A RegistryChain on a Midnight network, with every transaction paid by `wallet`. */
export function midnightRegistryChain(wallet: Wallet, config: NetworkConfig): RegistryChain {
  const providers = buildProviders(wallet, config);

  const txInfo = (data: { txId: unknown; blockHeight: unknown }): TxInfo => ({
    txId: String(data.txId),
    blockHeight: Number(data.blockHeight),
  });

  return {
    async deploy(admin, life) {
      const deployed = await deployContract(providers, {
        compiledContract: compiledRegistry,
        privateStateId: PRIVATE_STATE_ID,
        initialPrivateState: admin,
        args: [life],
      });
      const data = deployed.deployTxData.public;
      return { ...txInfo(data), contractAddress: data.contractAddress };
    },

    async call(contractAddress, as, call) {
      // Each call acts for one party: its private state answers the witnesses.
      await providers.privateStateProvider.forContract(contractAddress).set(PRIVATE_STATE_ID, as);
      const common = {
        compiledContract: compiledRegistry,
        contractAddress,
        privateStateId: PRIVATE_STATE_ID,
      };
      switch (call.circuit) {
        case "addMember": {
          const tx = await submitCallTx(providers, { ...common, circuitId: "addMember", args: [call.leaf] });
          return txInfo(tx.public);
        }
        case "registerClaim": {
          const tx = await submitCallTx(providers, {
            ...common,
            circuitId: "registerClaim",
            args: [call.key, call.registeredAt, call.expiresAt],
          });
          return txInfo(tx.public);
        }
        case "releaseClaim": {
          const tx = await submitCallTx(providers, {
            ...common,
            circuitId: "releaseClaim",
            args: [call.key],
          });
          return txInfo(tx.public);
        }
      }
    },

    async readLedger(contractAddress): Promise<Ledger | null> {
      const read = await providers.publicDataProvider.queryContractState(contractAddress);
      if (read === null) return null;
      if (read.contractState.era !== "v9") throw new Error("expected a ledger 9 contract state");
      return ledger(read.contractState.deserialize({ v9: ContractState }).data);
    },

    latestBlockTimestamp: () => latestBlockTimestamp(config.indexer),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* A session on the local network                                                             */
/* ------------------------------------------------------------------------------------------ */

/**
 * The wallet the official examples use on the local `undeployed` network: the node's genesis
 * block funds this seed (examples/voting/src/wallet.ts, LOCAL_SEEDS.ALICE). It is public, and
 * worth nothing anywhere else.
 */
const LOCAL_GENESIS_SEED = `${"0".repeat(63)}1`;

/** Whether anything answers HTTP at `url`. Any status counts; only no connection fails. */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits until the wallet's DUST, valued at the latest block's time, covers a deploy. On a new
 * local chain the genesis DUST is worth nothing until the first block after genesis, and a
 * transaction balanced before then fails ("could not balance dust").
 */
async function waitForDust(wallet: Wallet, indexer: string, timeoutMs = 10 * 60_000): Promise<void> {
  const minimum = minimumDust();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await Rx.firstValueFrom(wallet.facade.state());
    const blockTime = new Date(await latestBlockTimestamp(indexer));
    const balance = state.dust.availableCoins.length > 0 ? state.dust.balance(blockTime) : 0n;
    if (balance >= minimum) return;
    if (Date.now() > deadline)
      throw new Error(
        `the local wallet holds ${formatDust(balance)} DUST, below the ${formatDust(minimum)} a deploy needs`,
      );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

/**
 * Opens the genesis-funded wallet of the local network and returns a RegistryChain paid by it.
 * Refuses any other network: a deployment elsewhere uses a party's own funded wallet (#27).
 */
export async function openLocalRegistry(
  config: NetworkConfig,
): Promise<{ chain: RegistryChain; stop: () => Promise<void> }> {
  if (config.networkId !== "undeployed")
    throw new Error("the genesis wallet exists on the local `undeployed` network only");
  if (!(await answers(config.proofServer)))
    throw new Error(
      `no proof server at ${config.proofServer}: start the local services with \`pnpm infra:up\``,
    );
  if (!((await answers(config.node)) && (await answers(config.indexer))))
    throw new Error("the local Midnight node and indexer are not running: start them with `pnpm infra:up`");

  const { wallet } = await openAndSync("consortium", LOCAL_GENESIS_SEED, config);
  try {
    await waitForDust(wallet, config.indexer);
  } catch (error) {
    await wallet.facade.stop().catch(() => undefined);
    throw error;
  }
  return { chain: midnightRegistryChain(wallet, config), stop: () => wallet.facade.stop() };
}
