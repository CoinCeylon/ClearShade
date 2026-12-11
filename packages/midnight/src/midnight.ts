import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Contract,
  createRegistryPrivateState,
  witnesses,
  type RegistryPrivateState,
} from "@clearshade/financing-registry";
import { deployContract, findDeployedContract, submitCallTx } from "@midnightntwrk/midnight-js-contracts";
import { httpClientProofProvider } from "@midnightntwrk/midnight-js-http-client-proof-provider";
import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import { levelPrivateStateProvider } from "@midnightntwrk/midnight-js-level-private-state-provider";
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
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type Ledger9WalletProvider,
  type LedgerTransaction,
  type MidnightProviders,
  type TransactionAnswer,
} from "@midnightntwrk/midnight-js-types";
import { ttlOneHour, validatePassword } from "@midnightntwrk/midnight-js-utils";
import {
  DefaultForkSchedule,
  ProtocolVersion,
  type UnshieldedKeystore,
  type WalletFacade,
  WalletTransaction,
} from "@midnightntwrk/wallet-sdk";
import * as Rx from "rxjs";

import type { MidnightNetworkConfig } from "./config.js";
import { toMidnightError } from "./errors.js";
import type { FinalTx, RegistryCall, RegistryCircuit, RegistryTransport } from "./transport.js";

/*
 * The financing registry reached through Midnight.js 6.0.0 (#29, steps 1, 4 and 5). The provider
 * set, the wallet provider and the deploy, find and call helpers follow
 * midnightntwrk/midnight-examples at commit e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc:
 * examples/voting/src/providers.ts, src/wallet.ts (MidnightWalletProvider), scripts/deploy.ts
 * and scripts/cli.ts.
 *
 * `deployContract` and `submitCallTx` resolve when the transaction is final and its data has
 * been read back from the indexer; a transaction that is included and fails raises
 * TxFailedError, which becomes RejectedOnChain here.
 */

const PRIVATE_STATE_ID = "clearshade-financing-registry";

type RegistryContract = Contract<RegistryPrivateState>;
export type RegistryProviders = MidnightProviders<
  RegistryCircuit,
  typeof PRIVATE_STATE_ID,
  RegistryPrivateState
>;

/** The wallet that pays: built, started and synced by the caller (the wallet SDK's facade). */
export type MidnightWallet = {
  facade: WalletFacade;
  keystore: UnshieldedKeystore;
  seeds: { shielded: Uint8Array };
};

/**
 * Where Midnight.js keeps the private state and the contract's signing key: one encrypted
 * LevelDB store per bank, in `directory` (PRIVATE_STATE_DIR), backed up with the bank's
 * database. The password must be at least 16 characters with 3 character classes; without it
 * the store, and with it the signing key of a contract deployed from here, is lost.
 */
export type PrivateStateStore = {
  directory: string;
  password: () => string | Promise<string>;
  storeName?: string;
};

/**
 * A store for one process on a chain that is thrown away (the local network): a new temporary
 * directory and a random password that exists only in memory. `remove()` deletes it. Never for
 * a deployment that must be maintained later: the contract's signing key goes with the store.
 */
export function temporaryPrivateStateStore(random: (bytes: number) => Buffer = randomBytes): {
  store: PrivateStateStore;
  remove: () => void;
} {
  const directory = mkdtempSync(join(tmpdir(), "clearshade-private-state-"));
  // Random base64 passes the store's password policy almost always; draw again when it does not.
  let password = "";
  for (;;) {
    password = `${random(24).toString("base64")}aZ9!`;
    try {
      validatePassword(password);
      break;
    } catch {
      continue;
    }
  }
  return {
    store: { directory, password: () => password },
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

type UnboundTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/** Tells whether the transaction of the current call has been handed to the node. */
type Submission = { reset(): void; happened(): boolean };

/** The wallet as Midnight.js wants it: balances a proven transaction, signs it and submits it. */
function walletProviders(wallet: MidnightWallet, onSubmit: () => void) {
  const keys = ZswapSecretKeys.fromSeed(wallet.seeds.shielded);
  const activeProtocolVersion = async () =>
    (await Rx.firstValueFrom(wallet.facade.state())).activeProtocolVersion;

  const provider: Ledger9WalletProvider = {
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
  };

  const submitTx = async (tx: LedgerTransaction<"Finalized", "v9">): Promise<string> => {
    const finalized: FinalizedTransaction = Transaction.deserialize(
      "signature",
      "proof",
      "binding",
      tx.serialize(),
    );
    const active = await activeProtocolVersion();
    // From here on the node may have the transaction, whatever happens next.
    onSubmit();
    return String(
      await wallet.facade.submitTransaction(WalletTransaction.adopt("Finalized", finalized, active)),
    );
  };

  return {
    coinPublicKey: keys.coinPublicKey,
    walletProvider: createLedger9WalletProvider(provider),
    midnightProvider: createLedger9MidnightProvider(submitTx),
  };
}

/**
 * The provider set for one wallet and one private-state store. The proof server of `config` is
 * on this machine (the configuration refuses any other): it is sent the private state.
 */
export function buildProviders(
  wallet: MidnightWallet,
  config: MidnightNetworkConfig,
  store: PrivateStateStore,
  onSubmit: () => void = () => undefined,
): RegistryProviders {
  const { coinPublicKey, walletProvider, midnightProvider } = walletProviders(wallet, onSubmit);
  const zkConfigProvider = new NodeZkConfigProvider<RegistryCircuit>(config.zkConfigPath);
  return {
    privateStateProvider: levelPrivateStateProvider<typeof PRIVATE_STATE_ID, RegistryPrivateState>({
      midnightDbName: store.directory,
      privateStateStoreName: store.storeName ?? "financing-registry",
      privateStoragePasswordProvider: store.password,
      accountId: coinPublicKey,
    }),
    publicDataProvider: indexerPublicDataProvider(config.indexer, config.indexerWS),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(config.proofServer, zkConfigProvider),
    walletProvider,
    midnightProvider,
    config: { networkId: config.networkId, ttlSeconds: 3_600 },
  };
}

/** The three Midnight.js helpers the transport calls. Replaced by fakes in the unit tests. */
export type MidnightSdk = {
  deployContract: typeof deployContract;
  findDeployedContract: typeof findDeployedContract;
  submitCallTx: typeof submitCallTx;
};

const secretsOf = (state: RegistryPrivateState): Uint8Array[] =>
  [state.memberSecret, state.adminSecret, ...Object.values(state.claimSecrets)].filter(
    (secret): secret is Uint8Array => secret !== undefined,
  );

/**
 * A transport over a provider set. Calls run one at a time: a wallet cannot balance two
 * transactions at once without spending the same DUST twice.
 */
export function createMidnightTransport(parts: {
  providers: RegistryProviders;
  zkConfigPath: string;
  submission: Submission;
  sdk?: MidnightSdk;
}): RegistryTransport {
  const { providers, submission } = parts;
  const sdk = parts.sdk ?? { deployContract, findDeployedContract, submitCallTx };
  const compiled = CompiledContract.make<RegistryContract>("FinancingRegistry", Contract).pipe(
    CompiledContract.withWitnesses(witnesses),
    CompiledContract.withCompiledFileAssets(parts.zkConfigPath),
  );

  const final = (data: { txId: unknown; txHash: unknown; blockHeight: unknown }): FinalTx => ({
    txId: String(data.txId),
    txHash: String(data.txHash),
    blockHeight: Number(data.blockHeight),
  });

  let queue: Promise<unknown> = Promise.resolve();
  /** Runs `task` after every earlier one has finished, and turns its failure into a MidnightError. */
  const inTurn = <T>(circuit: string, secrets: Uint8Array[], task: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      submission.reset();
      try {
        return await task();
      } catch (failure) {
        throw toMidnightError(failure, { circuit, submitted: submission.happened(), secrets });
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    deploy: (admin, maxClaimLife) =>
      inTurn("deploy", secretsOf(admin), async () => {
        const deployed = await sdk.deployContract(providers, {
          compiledContract: compiled,
          privateStateId: PRIVATE_STATE_ID,
          initialPrivateState: admin,
          args: [maxClaimLife],
        });
        const data = deployed.deployTxData.public;
        return { ...final(data), contractAddress: data.contractAddress };
      }),

    verify: (contractAddress) =>
      inTurn("join", [], async () => {
        // Compares the verifier keys on chain with the compiled contract's. The private state it
        // stores is an empty one, with no secret: every call writes its own before it runs.
        await sdk.findDeployedContract(providers, {
          contractAddress,
          compiledContract: compiled,
          privateStateId: PRIVATE_STATE_ID,
          initialPrivateState: createRegistryPrivateState(),
        });
      }),

    call: (contractAddress, as, call: RegistryCall) =>
      inTurn(call.circuit, secretsOf(as), async () => {
        // The witnesses are synchronous and read only the private state, so the secrets of this
        // call go in first.
        await providers.privateStateProvider.forContract(contractAddress).set(PRIVATE_STATE_ID, as);
        const common = { compiledContract: compiled, contractAddress, privateStateId: PRIVATE_STATE_ID };
        switch (call.circuit) {
          case "addMember":
            return final(
              (await sdk.submitCallTx(providers, { ...common, circuitId: "addMember", args: [call.leaf] }))
                .public,
            );
          case "removeMember":
            return final(
              (
                await sdk.submitCallTx(providers, {
                  ...common,
                  circuitId: "removeMember",
                  args: [call.index],
                })
              ).public,
            );
          case "registerClaim":
            return final(
              (
                await sdk.submitCallTx(providers, {
                  ...common,
                  circuitId: "registerClaim",
                  args: [call.key, call.registeredAt, call.expiresAt],
                })
              ).public,
            );
          case "renewClaim":
            return final(
              (
                await sdk.submitCallTx(providers, {
                  ...common,
                  circuitId: "renewClaim",
                  args: [call.key, call.newExpiresAt],
                })
              ).public,
            );
          case "releaseClaim":
            return final(
              (await sdk.submitCallTx(providers, { ...common, circuitId: "releaseClaim", args: [call.key] }))
                .public,
            );
        }
      }),
  };
}

/** The transport of one bank node or one script run: a wallet, a network, a private-state store. */
export function midnightTransport(
  wallet: MidnightWallet,
  config: MidnightNetworkConfig,
  store: PrivateStateStore,
): RegistryTransport {
  let submitted = false;
  const submission: Submission = {
    reset: () => {
      submitted = false;
    },
    happened: () => submitted,
  };
  const providers = buildProviders(wallet, config, store, () => {
    submitted = true;
  });
  return createMidnightTransport({ providers, zkConfigPath: config.zkConfigPath, submission });
}
