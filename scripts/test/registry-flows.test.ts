import {
  createRegistryPrivateState,
  MAX_CLAIM_LIFE,
  pureCircuits,
  toHex,
} from "@clearshade/financing-registry";
import { describe, expect, it } from "vitest";

import {
  deployRegistry,
  leafOf,
  parseRegistryNetwork,
  smokeRegistry,
  type RegistryChain,
  type SmokeInput,
} from "../src/lib/registry-flows.js";
import { filled, NO_WAIT, simulatorChain, START, type FakeChain } from "./registry-fake.js";

/*
 * The deploy and smoke steps of #12, run against the contract simulator instead of a network.
 * Every secret is a fixed, obviously fake vector.
 */

const ADMIN_SECRET = filled(0xad);
const BANK_A = filled(0xa1);
const BANK_B = filled(0xb2);
const KEY = filled(0x77);
const CLAIM_SECRET_A = filled(0xc1);
const CLAIM_SECRET_B = filled(0xc2);

const MEMBERS = [
  { party: "bank-a", memberSecret: BANK_A },
  { party: "bank-b", memberSecret: BANK_B },
];
const SMOKE: SmokeInput = {
  bankA: BANK_A,
  bankB: BANK_B,
  key: KEY,
  claimSecretA: CLAIM_SECRET_A,
  claimSecretB: CLAIM_SECRET_B,
  waiting: NO_WAIT,
};

/** Everything the flows must never print: secrets, the key, and what is derived from them. */
const UNPRINTABLE = [
  ADMIN_SECRET,
  BANK_A,
  BANK_B,
  KEY,
  CLAIM_SECRET_A,
  CLAIM_SECRET_B,
  pureCircuits.auditTag(BANK_A),
  pureCircuits.auditTag(BANK_B),
  leafOf(BANK_A),
  leafOf(BANK_B),
].map(toHex);

function expectNothingSecretIn(lines: string[]) {
  const text = lines.join("\n");
  for (const hex of UNPRINTABLE) expect(text).not.toContain(hex);
}

async function deployed(lines: string[] = []) {
  const chain = simulatorChain();
  const result = await deployRegistry(
    chain,
    { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
    (line) => lines.push(line),
  );
  return { chain, result, lines };
}

const messageOf = async (attempt: Promise<unknown>): Promise<string> => {
  try {
    await attempt;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the flow to fail, and it did not");
};

describe("parseRegistryNetwork", () => {
  it("takes the local network, which is also the default", () => {
    expect(parseRegistryNetwork(undefined)).toBe("undeployed");
    expect(parseRegistryNetwork("undeployed")).toBe("undeployed");
  });

  it("leaves Preview to #27 and refuses everything else", () => {
    expect(() => parseRegistryNetwork("preview")).toThrow(/#27/);
    for (const network of ["mainnet", "preprod", "local", ""])
      expect(() => parseRegistryNetwork(network)).toThrow(/test networks only/);
  });
});

describe("deployRegistry", () => {
  it("deploys with the lifetime cap and adds each member's leaf", async () => {
    const { chain, result, lines } = await deployed();

    expect(result).toMatchObject({
      contractAddress: "fake-contract-1",
      deployTx: "tx-1",
      deployed: true,
      maxClaimLife: MAX_CLAIM_LIFE,
      memberCount: 2,
    });
    expect(result.added.map(({ party }) => party)).toEqual(["bank-a", "bank-b"]);
    expect(chain.transactions).toBe(3);

    const ledger = chain.simulator().ledger();
    expect(toHex(ledger.admin_commitment)).toBe(toHex(pureCircuits.adminKey(ADMIN_SECRET)));
    expect(ledger.max_claim_life).toBe(31_536_000n);
    for (const { memberSecret } of MEMBERS)
      expect(ledger.members.findPathForLeaf(leafOf(memberSecret))).toBeDefined();

    expect(lines.join("\n")).toMatch(/deployed {3}fake-contract-1 {2}tx tx-1/);
    expect(lines.join("\n")).toMatch(/member {5}bank-b: added/);
    expectNothingSecretIn(lines);
  });

  it("run again, keeps the contract and adds nothing", async () => {
    const { chain, result } = await deployed();
    const lines: string[] = [];
    const again = await deployRegistry(
      chain,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: result,
        waiting: NO_WAIT,
      },
      (line) => lines.push(line),
    );

    expect(again).toMatchObject({
      contractAddress: result.contractAddress,
      deployTx: result.deployTx,
      deployBlock: result.deployBlock,
      deployed: false,
      memberCount: 2,
      added: [],
    });
    expect(chain.transactions).toBe(3);
    expect(lines.filter((line) => line.includes("already in the tree"))).toHaveLength(2);
  });

  it("adds only the member that is missing", async () => {
    const chain = simulatorChain();
    const first = await deployRegistry(
      chain,
      { adminSecret: ADMIN_SECRET, members: MEMBERS.slice(0, 1), life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
      () => undefined,
    );
    const second = await deployRegistry(
      chain,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: first,
        waiting: NO_WAIT,
      },
      () => undefined,
    );
    expect(second.added.map(({ party }) => party)).toEqual(["bank-b"]);
    expect(second.memberCount).toBe(2);
    expect(chain.calls.filter((call) => call.circuit === "addMember")).toHaveLength(2);
  });

  it("deploys anew when the recorded contract is gone (the local chain was reset)", async () => {
    const chain = simulatorChain();
    const result = await deployRegistry(
      chain,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: { contractAddress: "contract-of-an-old-chain", deployTx: "old-tx", deployBlock: 7 },
        waiting: NO_WAIT,
      },
      () => undefined,
    );
    expect(result).toMatchObject({ contractAddress: "fake-contract-1", deployTx: "tx-1", deployed: true });
  });

  it("stops before adding members when the kept contract has another admin", async () => {
    const { chain, result } = await deployed();
    const before = chain.transactions;
    const message = await messageOf(
      deployRegistry(
        chain,
        {
          adminSecret: filled(0xee),
          members: MEMBERS,
          life: MAX_CLAIM_LIFE,
          existing: result,
          waiting: NO_WAIT,
        },
        () => undefined,
      ),
    );
    expect(message).toMatch(/admin_commitment .* is not the commitment of this admin secret/);
    expect(chain.transactions).toBe(before);
    expect(chain.calls).toHaveLength(2);
  });

  it("stops when the kept contract has another lifetime cap", async () => {
    const { chain, result } = await deployed();
    const message = await messageOf(
      deployRegistry(
        chain,
        { adminSecret: ADMIN_SECRET, members: MEMBERS, life: 100n, existing: result, waiting: NO_WAIT },
        () => undefined,
      ),
    );
    expect(message).toMatch(/max_claim_life .* is 31536000, not 100/);
  });

  it("refuses two parties with one member secret, before any transaction", async () => {
    const chain = simulatorChain();
    const message = await messageOf(
      deployRegistry(
        chain,
        {
          adminSecret: ADMIN_SECRET,
          members: [...MEMBERS, { party: "bank-c", memberSecret: BANK_A }],
          life: MAX_CLAIM_LIFE,
          waiting: NO_WAIT,
        },
        () => undefined,
      ),
    );
    expect(message).toMatch(/same member secret/);
    expect(chain.transactions).toBe(0);
  });

  it("fails when the indexer never shows the contract", async () => {
    const chain = simulatorChain();
    const blind: RegistryChain = { ...chain, readLedger: () => Promise.resolve(null) };
    const message = await messageOf(
      deployRegistry(
        blind,
        { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
        () => undefined,
      ),
    );
    expect(message).toMatch(/the indexer has no contract at fake-contract-1/);
  });

  it("fails when the indexer never shows an added leaf", async () => {
    const chain = simulatorChain();
    let empty: Awaited<ReturnType<RegistryChain["readLedger"]>> = null;
    const stale: RegistryChain = {
      ...chain,
      // Always the ledger as it was right after the deploy.
      readLedger: async (address) => (empty ??= await chain.readLedger(address)),
    };
    const message = await messageOf(
      deployRegistry(
        stale,
        { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
        () => undefined,
      ),
    );
    expect(message).toMatch(/does not show bank-a's leaf after 3 reads/);
  });
});

describe("smokeRegistry", () => {
  const claimIsGone = (chain: FakeChain) => expect(chain.simulator().ledger().claims.member(KEY)).toBe(false);

  it("registers, shows the claim, refuses the second bank, releases, and shows the key free", async () => {
    const { chain, result } = await deployed();
    const lines: string[] = [];
    const steps = await smokeRegistry(chain, result.contractAddress, SMOKE, (line) => lines.push(line));

    expect(steps.map(({ step }) => step)).toEqual([
      "unit",
      "register",
      "indexer",
      "refusal",
      "release",
      "indexer",
    ]);
    expect(steps[0]?.detail).toMatch(/registered_at_in_future.*block time is in seconds/);
    expect(steps[3]?.detail).toBe("bank-b refused on the same key (already_financed)");
    expect(lines).toHaveLength(6);
    claimIsGone(chain);

    // What reached the contract: the millisecond probe, the registration, bank B's attempt, the release.
    const registrations = chain.calls.filter((call) => call.circuit === "registerClaim");
    expect(registrations).toHaveLength(3);
    const [probe, real] = registrations;
    // The indexer's milliseconds, used as they are: a thousand times the block time.
    expect(probe?.registeredAt).toBe((START + 18n) * 1000n + 250n);
    expect(real?.registeredAt).toBe(START + 18n);
    expect(real?.expiresAt).toBe(START + 18n + 7n * 24n * 3_600n);
    expect(chain.calls.at(-1)?.circuit).toBe("releaseClaim");
    expectNothingSecretIn(lines);
  });

  it("can be run twice on one contract", async () => {
    const { chain, result } = await deployed();
    await smokeRegistry(chain, result.contractAddress, SMOKE, () => undefined);
    const steps = await smokeRegistry(chain, result.contractAddress, SMOKE, () => undefined);
    expect(steps).toHaveLength(6);
  });

  it("fails if a registered_at in milliseconds is accepted, and releases what that registered", async () => {
    const { chain, result } = await deployed();
    // A chain whose block time is in milliseconds: the unit the contract does NOT use.
    const milliseconds: RegistryChain = {
      ...chain,
      call: (address, as, call) => {
        chain.clock.seconds = BigInt(Math.floor(Number(START) * 1000));
        return chain.call(address, as, call);
      },
      latestBlockTimestamp: () => Promise.resolve(Number(START) * 1000),
    };
    const lines: string[] = [];
    const message = await messageOf(
      smokeRegistry(milliseconds, result.contractAddress, SMOKE, (line) => lines.push(line)),
    );
    expect(message).toMatch(/block time is NOT in seconds/);
    expect(lines.join("\n")).toMatch(/cleanup {4}released the test claim/);
    claimIsGone(chain);
  });

  it("fails if the second bank is NOT refused, and releases the claim", async () => {
    const { chain, result } = await deployed();
    let registrations = 0;
    const noUniqueness: RegistryChain = {
      ...chain,
      call: (address, as, call) => {
        // The third registration is bank B's: pretend the chain let it through.
        if (call.circuit === "registerClaim" && (registrations += 1) === 3)
          return Promise.resolve({ txId: "tx-double", blockHeight: 1 });
        return chain.call(address, as, call);
      },
    };
    const message = await messageOf(
      smokeRegistry(noUniqueness, result.contractAddress, SMOKE, () => undefined),
    );
    expect(message).toMatch(/bank-b's registration on the same key was NOT refused \(tx tx-double\)/);
    claimIsGone(chain);
  });

  it("fails if the second bank is refused for another reason than the live claim", async () => {
    const { chain, result } = await deployed();
    let registrations = 0;
    const wrongRefusal: RegistryChain = {
      ...chain,
      call: (address, as, call) =>
        // The third registration is bank B's: push its registered_at ahead of the block time,
        // so the contract refuses it for the time and never reaches the uniqueness check.
        call.circuit === "registerClaim" && (registrations += 1) === 3
          ? chain.call(address, as, { ...call, registeredAt: call.registeredAt + 10_000n })
          : chain.call(address, as, call),
    };
    const message = await messageOf(
      smokeRegistry(wrongRefusal, result.contractAddress, SMOKE, () => undefined),
    );
    expect(message).toBe("bank-b was refused as registered_at_in_future, not as already_financed");
    claimIsGone(chain);
  });

  it("fails if the indexer never shows the claim, and releases it", async () => {
    const { chain, result } = await deployed();
    const before = await chain.readLedger(result.contractAddress);
    const stale: RegistryChain = { ...chain, readLedger: () => Promise.resolve(before) };
    const message = await messageOf(smokeRegistry(stale, result.contractAddress, SMOKE, () => undefined));
    expect(message).toMatch(/the indexer does not show the claim after 3 reads/);
    claimIsGone(chain);
  });

  it("fails if the release does not free the key", async () => {
    const { chain, result } = await deployed();
    const keepsClaims: RegistryChain = {
      ...chain,
      call: (address, as, call) =>
        call.circuit === "releaseClaim"
          ? Promise.resolve({ txId: "tx-lost", blockHeight: 1 })
          : chain.call(address, as, call),
    };
    const message = await messageOf(
      smokeRegistry(keepsClaims, result.contractAddress, SMOKE, () => undefined),
    );
    expect(message).toMatch(/the indexer does not show the key as free after 3 reads/);
  });

  it("passes on an error that is not a refusal by the contract", async () => {
    const { chain, result } = await deployed();
    const offline: RegistryChain = { ...chain, call: () => Promise.reject(new Error("fetch failed")) };
    const message = await messageOf(smokeRegistry(offline, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("fetch failed");
  });

  it("fails if the millisecond probe is refused for another reason than the time", async () => {
    const { chain, result } = await deployed();
    let registrations = 0;
    const notTheTime: RegistryChain = {
      ...chain,
      call: (address, as, call) =>
        // The first registration is the probe: send it as a bank that is not a member, so it is
        // refused before the contract looks at registered_at.
        call.circuit === "registerClaim" && (registrations += 1) === 1
          ? chain.call(address, createRegistryPrivateState({ memberSecret: filled(0x0e) }), call)
          : chain.call(address, as, call),
    };
    const message = await messageOf(
      smokeRegistry(notTheTime, result.contractAddress, SMOKE, () => undefined),
    );
    expect(message).toBe(
      "a registered_at in milliseconds was refused as not_a_member, not as registered_at_in_future",
    );
    claimIsGone(chain);
  });

  it("fails if the indexer shows another claim than the one registered, and releases it", async () => {
    const { chain, result } = await deployed();
    let registrations = 0;
    const altered: RegistryChain = {
      ...chain,
      call: (address, as, call) =>
        // The second registration is the real one: let it land with another expiry.
        call.circuit === "registerClaim" && (registrations += 1) === 2
          ? chain.call(address, as, { ...call, expiresAt: call.expiresAt + 1n })
          : chain.call(address, as, call),
    };
    const message = await messageOf(smokeRegistry(altered, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("the claim the indexer shows is not the claim bank-a registered");
    claimIsGone(chain);
  });

  it("refuses to start on a key that already has a claim, and leaves that claim alone", async () => {
    const { chain, result } = await deployed();
    const holder = createRegistryPrivateState({
      memberSecret: BANK_B,
      claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_B },
    });
    await chain.call(result.contractAddress, holder, {
      circuit: "registerClaim",
      key: KEY,
      registeredAt: chain.clock.seconds,
      expiresAt: chain.clock.seconds + 3_600n,
    });
    const calls = chain.calls.length;

    const message = await messageOf(smokeRegistry(chain, result.contractAddress, SMOKE, () => undefined));
    expect(message).toMatch(/the test key already has a claim/);
    expect(chain.calls).toHaveLength(calls);
    expect(chain.simulator().ledger().claims.member(KEY)).toBe(true);
  });

  it("refuses to start when a bank is not a member, or there is no contract", async () => {
    const { chain, result } = await deployed();
    expect(
      await messageOf(
        smokeRegistry(chain, result.contractAddress, { ...SMOKE, bankB: filled(0x0e) }, () => undefined),
      ),
    ).toMatch(/bank-b is not a member of fake-contract-1: run the deploy first/);
    expect(await messageOf(smokeRegistry(chain, "no-such-contract", SMOKE, () => undefined))).toMatch(
      /the indexer has no contract at no-such-contract/,
    );
    expect(chain.calls.filter((call) => call.circuit !== "addMember")).toHaveLength(0);
  });
});
