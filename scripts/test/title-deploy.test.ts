import { resolve } from "node:path";

import {
  blueprintHashes,
  DEPOSIT_ASSET_NAME,
  loadBlueprint,
  parseTitleDeployment,
  REGISTRY_ASSET_NAME,
  scriptAddress,
  scriptHash,
  verifyDeployment,
  type Blueprint,
  type Deployment,
  type TitleDeployment,
} from "@clearshade/cardano";
import { describe, expect, it } from "vitest";

import {
  alwaysFailScript,
  depositScript,
  emptyDeployment,
  FrozenValidatorError,
  registryScript,
  titleScript,
} from "../src/lib/deploy-plan.js";
import { ROOT } from "../src/lib/env.js";
import { referenceScriptLive } from "../src/lib/reference-script.js";
import {
  assertTitleFrozen,
  deployTitle,
  planTitleDeploy,
  redeployRequested,
  REDEPLOY_FLAG,
  reportTitle,
  TitleDeployRefusal,
  type TitleDeploying,
} from "../src/lib/title-deploy.js";
import {
  addressHex,
  adaUtxo,
  DEPLOYER_ADDRESS,
  fakeChain,
  fakeWallet,
  outputsOf,
  type FakeChain,
  type FakeWallet,
} from "./fake-chain.js";

/*
 * The title step of the deploy (#26), run against a chain and a wallet that are fakes
 * (test/fake-chain.ts): the real blueprint, the real transaction builder, and nothing sent
 * anywhere. No key exists in these tests: the fake wallet returns a transaction unsigned.
 */

/**
 * For a test that builds a transaction. The first build in a process loads Mesh's serializer,
 * which takes seconds here and many times longer on the CI runner.
 */
const BUILDS_A_TRANSACTION = 120_000;

const blueprint = loadBlueprint(resolve(ROOT, "contracts/cardano/plutus.json"));
const seed = { txHash: "5e".repeat(32), outputIndex: 0 };
const ref = (byte: string) => ({ txHash: byte.repeat(32), outputIndex: 0 });

/** A deployment file with registry and deposit deployed from this blueprint, and no title. */
function deployed(network: "devnet" | "preprod" = "devnet"): Deployment {
  const registry = registryScript(blueprint, seed);
  const deposit = depositScript(blueprint, registry.hash);
  return {
    ...emptyDeployment(network, blueprint),
    registry: {
      seed,
      scriptHash: registry.hash,
      policyId: registry.hash,
      address: scriptAddress(registry.code, 0),
      assetName: REGISTRY_ASSET_NAME,
      blueprintHash: registry.blueprintHash,
      bootstrapTx: "cd".repeat(32),
      referenceScript: ref("ab"),
    },
    deposit: {
      params: [registry.hash],
      scriptHash: deposit.hash,
      policyId: deposit.hash,
      assetName: DEPOSIT_ASSET_NAME,
      blueprintHash: deposit.blueprintHash,
      referenceScript: ref("ac"),
    },
  };
}

const policies = (deployment: Deployment): [string, string] => [
  deployment.registry?.policyId ?? "",
  deployment.deposit?.policyId ?? "",
];

/** The title section the step writes for `deployment`, with a made-up reference output. */
function titleSection(deployment: Deployment): TitleDeployment {
  const params = policies(deployment);
  const script = titleScript(blueprint, params[0], params[1]);
  return {
    params,
    scriptHash: script.hash,
    policyId: script.hash,
    address: scriptAddress(script.code, 0),
    blueprintHash: script.blueprintHash,
    referenceScript: ref("ad"),
  };
}

/** A title section as an earlier version of the validator would have left it: another script. */
function earlierTitleSection(deployment: Deployment): TitleDeployment {
  const [registry, deposit] = policies(deployment);
  // Any other script will do for "another hash": here, the parameters the wrong way round.
  const other = titleScript(blueprint, deposit, registry);
  return {
    ...titleSection(deployment),
    scriptHash: other.hash,
    policyId: other.hash,
    address: scriptAddress(other.code, 0),
    blueprintHash: "0f".repeat(28),
  };
}

/** A copy of the blueprint in which always_fail compiles to other bytes, as another trace level would give. */
function blueprintBuiltOtherwise(): Blueprint {
  const copy = structuredClone(blueprint);
  for (const validator of copy.validators)
    if (validator.title.startsWith("always_fail.") && validator.compiledCode !== undefined)
      validator.compiledCode = `${validator.compiledCode.slice(0, -2)}${
        validator.compiledCode.endsWith("00") ? "01" : "00"
      }`;
  const computed = blueprintHashes(copy).find(({ name }) => name === "always_fail")?.computed;
  for (const validator of copy.validators)
    if (validator.title.startsWith("always_fail.") && computed !== undefined) validator.hash = computed;
  return copy;
}

const plan = (deployment: Deployment, redeploy = false, network: string = deployment.network) =>
  planTitleDeploy({ network, deployment, blueprint, redeploy });

const refusal = (attempt: () => unknown): string => {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(TitleDeployRefusal);
    return error instanceof Error ? error.message : "";
  }
  throw new Error("expected a refusal, and there was none");
};

describe("planning the title deployment", () => {
  it("applies the registry policy ID, then the tUSD-D policy ID, and gives the enterprise address", () => {
    const deployment = deployed();
    const [registry, deposit] = policies(deployment);
    const planned = plan(deployment);

    expect(planned.params).toEqual([registry, deposit]);
    expect(planned.script.hash).toBe(titleScript(blueprint, registry, deposit).hash);
    expect(planned.script.hash).not.toBe(titleScript(blueprint, deposit, registry).hash);
    expect(planned.script.hash).toMatch(/^[0-9a-f]{56}$/);
    // Header byte 0x70: script payment credential, no staking part, test network.
    expect(addressHex(planned.address)).toBe(`70${planned.script.hash}`);
    expect(planned.replaces).toBeNull();
  });

  it("plans the same for Preprod", () => {
    expect(plan(deployed("preprod")).script.hash).toBe(plan(deployed("devnet")).script.hash);
  });

  it.each(["mainnet", "preview", "sanchonet", ""])("refuses the network %j", (network) => {
    expect(refusal(() => plan(deployed(), false, network))).toMatch(/preprod or devnet only/);
  });

  it("refuses a deployment file that is for another network", () => {
    expect(refusal(() => plan(deployed("devnet"), false, "preprod"))).toMatch(/for devnet, not preprod/);
  });

  it("refuses when a parameter is not recorded", () => {
    expect(refusal(() => plan({ ...deployed(), deposit: null }))).toMatch(/deposit is recorded/);
    expect(refusal(() => plan({ ...deployed(), registry: null }))).toMatch(/registry is recorded/);
    expect(refusal(() => plan({ ...deployed(), registry: null, deposit: null }))).toMatch(
      /neither is recorded.*deploy registry and deposit first/,
    );
  });

  it("refuses when a recorded validator no longer matches the blueprint", () => {
    const changed = deployed();
    if (changed.registry) changed.registry.blueprintHash = "0".repeat(56);
    expect(refusal(() => plan(changed))).toMatch(/registry\.blueprintHash/);

    const moved = deployed();
    if (moved.deposit) moved.deposit.policyId = "1".repeat(56);
    expect(refusal(() => plan(moved))).toMatch(/deposit\.policyId/);
  });

  it("refuses a blueprint built at another trace level than the one recorded", () => {
    // The file says how it was built: anything but the committed blueprint's settings is refused.
    expect(refusal(() => plan({ ...deployed(), traceLevel: "verbose" }))).toMatch(
      /traceLevel: recorded verbose.*\n.*\n?.*trace level verbose/s,
    );
    expect(refusal(() => plan({ ...deployed(), aiken: "1.1.21" }))).toMatch(/aiken: recorded 1\.1\.21/);
    // And a blueprint whose code differs from what was deployed gives other hashes.
    const message = refusal(() =>
      planTitleDeploy({
        network: "devnet",
        deployment: deployed(),
        blueprint: blueprintBuiltOtherwise(),
        redeploy: false,
      }),
    );
    expect(message).toMatch(/alwaysFail\.scriptHash/);
    expect(message).toMatch(/not the one registry and deposit were deployed from/);
  });

  it("refuses when deposit was deployed for another registry", () => {
    const other = deployed();
    if (other.deposit) other.deposit.params = ["2".repeat(56)];
    expect(refusal(() => plan(other))).toMatch(/deposit\.params\[0\]/);
  });

  it("refuses a second deployment of an unchanged title, with or without the flag", () => {
    const deployment = { ...deployed(), title: titleSection(deployed()) };
    expect(refusal(() => plan(deployment))).toMatch(/already deployed .*nothing is deployed twice/);
    expect(refusal(() => plan(deployment, true))).toMatch(/nothing to redeploy/);
  });

  it("refuses to replace a recorded title unless the flag that names the consequence is given", () => {
    const deployment = { ...deployed(), title: earlierTitleSection(deployed()) };
    const message = refusal(() => plan(deployment));
    expect(message).toMatch(/strands every title/);
    expect(message).toContain(`--${REDEPLOY_FLAG}`);
    expect(REDEPLOY_FLAG).toBe("redeploy-and-strand-every-title");

    const replaced = plan(deployment, true);
    expect(replaced.replaces).toEqual(earlierTitleSection(deployed()));
    expect(replaced.script.hash).toBe(titleSection(deployed()).policyId);
  });

  it("refuses the flag when there is nothing to replace", () => {
    expect(refusal(() => plan(deployed(), true))).toMatch(/nothing to replace/);
  });

  it("refuses to deploy over a title section it did not write", () => {
    expect(refusal(() => plan({ ...deployed(), title: { policy: "f".repeat(56) } }))).toMatch(
      /a shape this script does not write/,
    );
    expect(refusal(() => plan({ ...deployed(), title: { policy: "f".repeat(56) } }, true))).toMatch(
      /a shape this script does not write/,
    );
  });
});

describe("the redeploy flag", () => {
  it("is off unless it is given", () => {
    for (const only of [undefined, "registry", "deposit", "title"]) {
      expect(redeployRequested(only, undefined)).toBe(false);
      expect(redeployRequested(only, false)).toBe(false);
    }
  });

  it("is taken with --only title and refused with anything else", () => {
    expect(redeployRequested("title", true)).toBe(true);
    for (const only of [undefined, "registry", "deposit"])
      expect(() => redeployRequested(only, true)).toThrow(
        "--redeploy-and-strand-every-title is for --only title and nothing else",
      );
  });
});

describe("the freeze check of a recorded title", () => {
  it("passes when no title is recorded, and when the recorded one matches", () => {
    expect(() => assertTitleFrozen(deployed(), blueprint)).not.toThrow();
    expect(() =>
      assertTitleFrozen({ ...deployed(), title: titleSection(deployed()) }, blueprint),
    ).not.toThrow();
  });

  it.each([
    ["another policy ID", (title: TitleDeployment) => ({ ...title, policyId: "3".repeat(56) })],
    ["another script hash", (title: TitleDeployment) => ({ ...title, scriptHash: "3".repeat(56) })],
    ["another blueprint hash", (title: TitleDeployment) => ({ ...title, blueprintHash: "3".repeat(56) })],
    ["another address", (title: TitleDeployment) => ({ ...title, address: DEPLOYER_ADDRESS })],
    [
      "parameters the wrong way round",
      (title: TitleDeployment) => ({ ...title, params: [title.params[1], title.params[0]] }),
    ],
    ["a shape the script does not write", () => ({ policy: "f".repeat(56) })],
  ])("stops on %s", (_what, change) => {
    const deployment = { ...deployed(), title: change(titleSection(deployed())) };
    expect(() => assertTitleFrozen(deployment, blueprint)).toThrow(FrozenValidatorError);
  });

  it("stops on a title that was deployed for another registry or another tUSD-D policy", () => {
    // Each section is right in itself: its hash and address are what its own parameters give.
    const [registry, deposit] = policies(deployed());
    const sectionFor = (registryPolicy: string, depositPolicy: string): TitleDeployment => {
      const script = titleScript(blueprint, registryPolicy, depositPolicy);
      return {
        ...titleSection(deployed()),
        params: [registryPolicy, depositPolicy],
        scriptHash: script.hash,
        policyId: script.hash,
        address: scriptAddress(script.code, 0),
      };
    };
    for (const title of [sectionFor("9".repeat(56), deposit), sectionFor(registry, "9".repeat(56))])
      expect(() => assertTitleFrozen({ ...deployed(), title }, blueprint)).toThrow(FrozenValidatorError);
    expect(() =>
      assertTitleFrozen({ ...deployed(), title: sectionFor(registry, deposit) }, blueprint),
    ).not.toThrow();
  });

  it("stops when the validator changed since the title was deployed", () => {
    const deployment = { ...deployed(), title: earlierTitleSection(deployed()) };
    expect(() => assertTitleFrozen(deployment, blueprint)).toThrow(
      "title: validator changed since deployment; see the freeze rule in #26",
    );
  });
});

type Run = {
  chain: FakeChain;
  wallet: FakeWallet;
  lines: string[];
  saved: Deployment[];
  deploying: TitleDeploying;
};

function setUp(deployment: Deployment, options: { redeploy?: boolean; wallet?: FakeWallet } = {}): Run {
  const chain = fakeChain();
  const wallet = options.wallet ?? fakeWallet();
  const lines: string[] = [];
  const saved: Deployment[] = [];
  const deploying: TitleDeploying = {
    network: deployment.network,
    chain,
    deployer: wallet,
    alwaysFailAddress: deployment.alwaysFail.address,
    log: (line) => lines.push(line),
    deployment,
    blueprint,
    redeploy: options.redeploy ?? false,
    save: (updated) => {
      chain.events.push("save");
      saved.push(updated);
    },
  };
  return { chain, wallet, lines, saved, deploying };
}

const messageOf = async (attempt: Promise<unknown>): Promise<string> => {
  try {
    await attempt;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  throw new Error("expected the deployment to fail, and it did not");
};

describe("deploying the title against a fake chain", () => {
  it(
    "publishes the reference script in one transaction, waits for it, then records the title",
    async () => {
      const before = deployed();
      const { chain, wallet, lines, saved, deploying } = setUp(before);
      const result = await deployTitle(deploying);
      const expected = titleSection(before);

      // One transaction, signed once by the deployer and submitted once.
      expect(chain.submitted).toHaveLength(1);
      expect(wallet.signed).toEqual(chain.submitted);
      const [tx] = chain.submitted;
      const [locked, change, ...others] = outputsOf(tx ?? "");
      expect(others).toEqual([]);

      // Output 0: at the always_fail address, carrying the title script as a Plutus V3 reference script.
      const alwaysFail = alwaysFailScript(blueprint);
      expect(locked?.addressHex).toBe(`70${alwaysFail.hash}`);
      expect(locked?.addressHex).toBe(addressHex(before.alwaysFail.address));
      expect(locked?.referenceScript?.language).toBe(3n);
      // The bytes in the output are the title script's own: wrapped again as CBOR bytes they are
      // exactly the script that was planned, whose hash is the policy ID that gets recorded.
      const published = titleScript(blueprint, ...policies(before));
      const scriptHex = locked?.referenceScript?.scriptHex ?? "";
      const asCborBytes = `59${(scriptHex.length / 2).toString(16).padStart(4, "0")}${scriptHex}`;
      expect(asCborBytes).toBe(published.code);
      expect(scriptHash(asCborBytes)).toBe(expected.policyId);
      expect(locked?.lovelace).toBeGreaterThan(20_000_000n);
      // Output 1: the change, back to the deployer, with no script.
      expect(change?.addressHex).toBe(addressHex(DEPLOYER_ADDRESS));
      expect(change?.referenceScript).toBeNull();

      // Recorded only after the transaction was in a block, and once.
      const txHash = result.title?.referenceScript;
      expect(chain.events).toEqual([
        `submit ${(txHash as { txHash: string }).txHash}`,
        `confirmed ${(txHash as { txHash: string }).txHash}`,
        "save",
      ]);
      expect(saved).toEqual([result]);

      // The section has the six fields, in the shape the services check.
      const title = parseTitleDeployment(result.title);
      expect(title).toEqual({
        ...expected,
        referenceScript: { txHash: (txHash as { txHash: string }).txHash, outputIndex: 0 },
      });
      expect(Object.keys(title).sort()).toEqual(
        ["address", "blueprintHash", "params", "policyId", "referenceScript", "scriptHash"].sort(),
      );
      expect(title.policyId).toBe(title.scriptHash);
      expect(title.params).toEqual(policies(before));
      // Everything else in the file is as it was.
      expect({ ...result, title: null }).toEqual(before);

      // What was written passes the check every service runs at start-up, title included.
      const verified = verifyDeployment(blueprint, result);
      expect(verified.notDeployed).toEqual([]);
      expect(verified.scripts.title?.hash).toBe(title.policyId);
      expect(verified.scripts.title?.address).toBe(title.address);
      expect(() => assertTitleFrozen(result, blueprint)).not.toThrow();

      // The output is on the (fake) chain where the record says it is.
      expect(await referenceScriptLive(chain, before.alwaysFail.address, title.referenceScript)).toBe(true);

      expect(lines.join("\n")).toContain(`policy ID ${title.policyId}`);
      expect(lines.join("\n")).toContain(`address   ${title.address}`);
      expect(lines.join("\n")).toMatch(/reference script submitted \(\d+\.\d{6} tADA locked\)/);
      expect(lines.join("\n")).toContain("confirmed and recorded");
      expect(lines.join("\n")).not.toContain("REPLACES");
    },
    BUILDS_A_TRANSACTION,
  );

  it(
    "refuses to run a second time and submits nothing",
    async () => {
      const first = setUp(deployed());
      const written = await deployTitle(first.deploying);

      const second = setUp(written);
      expect(await messageOf(deployTitle(second.deploying))).toMatch(
        /^TitleDeployRefusal: title is already deployed/,
      );
      expect(second.chain.submitted).toEqual([]);
      expect(second.wallet.signed).toEqual([]);
      expect(second.saved).toEqual([]);
      expect(second.chain.calls).toEqual([]);
    },
    BUILDS_A_TRANSACTION,
  );

  it(
    "records nothing when the transaction is not confirmed in time",
    async () => {
      const { chain, saved, lines, deploying } = setUp(deployed());
      chain.confirms = false;
      const message = await messageOf(deployTitle({ ...deploying, confirmTimeoutMs: 25 }));

      expect(message).toMatch(/was not confirmed within/);
      expect(chain.submitted).toHaveLength(1);
      expect(saved).toEqual([]);
      expect(chain.events).toHaveLength(1);
      // The hash of the transaction that may still land is in the log.
      expect(lines.join("\n")).toMatch(/reference script submitted .*devnet transaction [0-9a-f]{64}/);
    },
    BUILDS_A_TRANSACTION,
  );

  it("refuses before building anything when the deployer cannot pay", async () => {
    const poor = setUp(deployed(), { wallet: fakeWallet([adaUtxo(10_000_000n)]) });
    expect(await messageOf(deployTitle(poor.deploying))).toMatch(
      /^TitleDeployRefusal: the deployer holds 10\.000000 tADA in plain ADA and needs at least \d+\.\d{6} tADA/,
    );
    const empty = setUp(deployed(), { wallet: fakeWallet([]) });
    expect(await messageOf(deployTitle(empty.deploying))).toMatch(/holds 0\.000000 tADA/);
    for (const run of [poor, empty]) {
      expect(run.wallet.signed).toEqual([]);
      expect(run.chain.submitted).toEqual([]);
      expect(run.saved).toEqual([]);
    }
  });

  it.each([
    ["no recorded deposit", (d: Deployment): Deployment => ({ ...d, deposit: null }), false],
    ["a file for another network", (d: Deployment): Deployment => ({ ...d, network: "preprod" }), false],
    [
      "a recorded trace level that is not the blueprint's",
      (d: Deployment): Deployment => ({ ...d, traceLevel: "compact" }),
      false,
    ],
    ["a title that is recorded", (d: Deployment): Deployment => ({ ...d, title: titleSection(d) }), false],
    [
      "a changed title without the flag",
      (d: Deployment): Deployment => ({ ...d, title: earlierTitleSection(d) }),
      false,
    ],
    ["the flag with nothing recorded", (d: Deployment): Deployment => d, true],
  ])("touches neither the chain nor the wallet on %s", async (_what, change, redeploy) => {
    const { chain, wallet, saved, deploying } = setUp(change(deployed()), { redeploy });
    // The network the run was started for stays the devnet, whatever the file says.
    const message = await messageOf(deployTitle({ ...deploying, network: "devnet" }));
    expect(message).toMatch(/^TitleDeployRefusal: /);
    expect(chain.calls).toEqual([]);
    expect(chain.submitted).toEqual([]);
    expect(wallet.signed).toEqual([]);
    expect(saved).toEqual([]);
  });

  it(
    "replaces a recorded title only under the flag, and says what that does",
    async () => {
      const before = { ...deployed(), title: earlierTitleSection(deployed()) };
      const { chain, saved, lines, deploying } = setUp(before, { redeploy: true });
      const result = await deployTitle(deploying);

      expect(chain.submitted).toHaveLength(1);
      expect(saved).toEqual([result]);
      const title = parseTitleDeployment(result.title);
      expect(title.policyId).toBe(titleSection(deployed()).policyId);
      expect(title.policyId).not.toBe(earlierTitleSection(deployed()).policyId);
      expect(() => verifyDeployment(blueprint, result)).not.toThrow();
      expect(lines.join("\n")).toContain(
        `REPLACES the recorded title (policy ID ${earlierTitleSection(deployed()).policyId})`,
      );
    },
    BUILDS_A_TRANSACTION,
  );

  it(
    "deploys on a file that says preprod exactly as on the devnet, still against the fake chain",
    async () => {
      const { chain, lines, deploying } = setUp(deployed("preprod"));
      const result = await deployTitle(deploying);
      expect(chain.submitted).toHaveLength(1);
      expect(result.network).toBe("preprod");
      expect(lines.join("\n")).toMatch(/https:\/\/preprod\.cardanoscan\.io\/transaction\/[0-9a-f]{64}/);
    },
    BUILDS_A_TRANSACTION,
  );
});

describe("reporting on the title in a run that does not deploy it", () => {
  const report = async (deployment: Deployment, chain: FakeChain) => {
    const lines: string[] = [];
    await reportTitle({
      network: deployment.network,
      chain,
      alwaysFailAddress: deployment.alwaysFail.address,
      log: (line) => lines.push(line),
      deployment,
    });
    return lines.join("\n");
  };

  it("says it is not deployed and how it is deployed", async () => {
    const chain = fakeChain();
    expect(await report(deployed(), chain)).toMatch(/title: +not deployed\. .*--only title/);
    expect(chain.calls).toEqual([]);
  });

  it("stops when the recorded reference script is not on the chain", async () => {
    const deployment = { ...deployed(), title: titleSection(deployed()) };
    await expect(report(deployment, fakeChain())).rejects.toThrow(
      "title: its reference-script output is not on the chain, or the chain could not be read",
    );
  });

  it("says it is already deployed when the reference script is there", async () => {
    const deployment = { ...deployed(), title: titleSection(deployed()) };
    const chain = fakeChain();
    chain.ledger.set(addressHex(deployment.alwaysFail.address), [{ ...ref("ad"), lovelace: 25_000_000n }]);
    expect(await report(deployment, chain)).toMatch(
      /title: +already deployed\. Reference script devnet transaction adad/,
    );
  });
});
