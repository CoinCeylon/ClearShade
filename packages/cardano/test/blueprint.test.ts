import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  applyParams,
  applyScript,
  BLUEPRINT_PATH,
  BlueprintError,
  blueprintHashes,
  blueprintValidators,
  bytes,
  DeploymentMismatchError,
  deploymentPath,
  enterpriseScriptAddress,
  findValidator,
  int,
  loadBlueprint,
  loadDeployment,
  loadVerifiedDeployment,
  outputReference,
  parseBlueprint,
  parseDeployment,
  scriptAddress,
  scriptHash,
  verifyDeployment,
  type Blueprint,
  type Deployment,
} from "../src/index.js";
import { verifyDeploymentCli } from "../src/verify-deployment-cli.js";

const root = resolve(fileURLToPath(import.meta.url), "../../../..");
const plutusJson = resolve(root, "contracts/cardano/plutus.json");
const preprodJson = resolve(root, "deployments/preprod.json");
const blueprint = loadBlueprint(plutusJson);
const preprod = (): Deployment => parseDeployment(JSON.parse(readFileSync(preprodJson, "utf8")));

const seed = outputReference(`5eed${"0".repeat(60)}`, 0);

const scratch = mkdtempSync(join(tmpdir(), "cs-cardano-blueprint-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
function scratchFile(name: string, json: unknown): string {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(json, null, 2));
  return path;
}

describe("blueprint", () => {
  it("gives a script without parameters the hash plutus.json records", () => {
    const alwaysFail = applyScript(blueprint, "always_fail.always_fail.spend");
    expect(alwaysFail.hash).toBe(alwaysFail.blueprintHash);
  });

  it("gives the same hash when the same parameters are applied twice", () => {
    const first = applyScript(blueprint, "registry.registry.mint", [seed]);
    const second = applyScript(blueprint, "registry.registry.mint", [seed]);
    expect(first).toEqual(second);
    expect(first.hash).not.toBe(first.blueprintHash);
  });

  it("gives a different policy for a different seed", () => {
    const other = outputReference(`5eed${"0".repeat(60)}`, 1);
    expect(applyScript(blueprint, "registry.registry.mint", [other]).hash).not.toBe(
      applyScript(blueprint, "registry.registry.mint", [seed]).hash,
    );
  });

  it("applies the registry policy ID to deposit", () => {
    const registry = applyScript(blueprint, "registry.registry.mint", [seed]);
    const deposit = applyScript(blueprint, "deposit.deposit.mint", [bytes(registry.hash)]);
    expect(deposit.hash).toMatch(/^[0-9a-f]{56}$/);
    expect(deposit.blueprintHash).toBe(
      blueprint.validators.find((entry) => entry.title === "deposit.deposit.mint")?.hash,
    );
  });

  it("gives a test-network enterprise script address", () => {
    const { code } = applyScript(blueprint, "always_fail.always_fail.spend");
    // Header byte 0x70: enterprise address, script payment credential, network 0.
    expect(scriptAddress(code, 0)).toMatch(/^addr_test1w[02-9ac-hj-np-z]{52}$/);
    expect(enterpriseScriptAddress(code, 0)).toBe(scriptAddress(code, 0));
  });

  it("refuses an unknown validator", () => {
    expect(() => applyScript(blueprint, "no_such.no_such.spend")).toThrow(BlueprintError);
    expect(() => findValidator(blueprint, "no_such")).toThrow('plutus.json has no validator "no_such"');
  });

  it("refuses a blueprint from another compiler version or Plutus version", () => {
    const preamble = { plutusVersion: "v3", compiler: { name: "Aiken", version: "v1.1.21+abc" } };
    expect(() => parseBlueprint({ preamble, validators: [] })).toThrow(/Aiken 1\.1\.24/);
    expect(() => parseBlueprint({ preamble: { ...preamble, plutusVersion: "v2" }, validators: [] })).toThrow(
      BlueprintError,
    );
  });

  it("loads the repository's blueprint when no path is given", () => {
    expect(BLUEPRINT_PATH).toBe(plutusJson);
    expect(loadBlueprint()).toEqual(blueprint);
  });

  it("says which file it could not read, or could not parse", () => {
    expect(() => loadBlueprint(join(scratch, "absent.json"))).toThrow(
      /cannot read the blueprint at .*absent\.json/,
    );
    const path = join(scratch, "broken.json");
    writeFileSync(path, "{ not json");
    expect(() => loadBlueprint(path)).toThrow(/is not JSON/);
  });
});

describe("the always_fail check: Mesh's hash of the compiled code is the hash in plutus.json", () => {
  it("holds for always_fail, which takes no parameters", () => {
    const alwaysFail = findValidator(blueprint, "always_fail");
    expect(alwaysFail.parameters).toEqual([]);
    expect(applyParams(blueprint, "always_fail").hash).toBe(alwaysFail.hash);
    expect(scriptHash(applyParams(blueprint, "always_fail").code)).toBe(alwaysFail.hash);
  });

  it("holds for every validator's code before parameters are applied", () => {
    const hashes = blueprintHashes(blueprint);
    expect(hashes.length).toBeGreaterThanOrEqual(3);
    for (const { name, recorded, computed } of hashes) expect(computed, name).toBe(recorded);
  });

  it("fails when the compiled code is wrapped in CBOR once more", () => {
    // What a hand-made wrapper would do: the same bytes inside one more byte string.
    const alwaysFail = findValidator(blueprint, "always_fail");
    const length = (alwaysFail.compiledCode.length / 2).toString(16).padStart(4, "0");
    const wrapped = structuredClone(blueprint);
    for (const entry of wrapped.validators)
      if (entry.title.startsWith("always_fail."))
        entry.compiledCode = `59${length}${alwaysFail.compiledCode}`;
    const [hash] = blueprintHashes(wrapped).filter(({ name }) => name === "always_fail");
    expect(hash?.computed).not.toBe(hash?.recorded);
  });
});

describe("validators are read from the blueprint, one per validator", () => {
  it("groups the handlers of each validator", () => {
    const validators = blueprintValidators(blueprint);
    const names = validators.map((validator) => validator.name);
    expect(names).toEqual(expect.arrayContaining(["always_fail", "registry", "deposit"]));
    expect(new Set(names).size).toBe(names.length);
    expect(findValidator(blueprint, "registry").handlers).toEqual(["mint", "spend", "else"]);
    expect(findValidator(blueprint, "registry").key).toBe("registry.registry");
  });

  it("finds a validator by its name, by module and name, or by a handler's title", () => {
    const byName = findValidator(blueprint, "deposit");
    expect(findValidator(blueprint, "deposit.deposit")).toEqual(byName);
    expect(findValidator(blueprint, "deposit.deposit.mint")).toEqual(byName);
    expect(findValidator(blueprint, "deposit.deposit.else")).toEqual(byName);
  });

  it("reads each validator's parameters, in order, with their kinds", () => {
    expect(findValidator(blueprint, "registry").parameters).toEqual([
      { name: "seed", kind: "constructor", type: "OutputReference" },
    ]);
    expect(findValidator(blueprint, "deposit").parameters).toEqual([
      { name: "registry_policy", kind: "bytes", type: "PolicyId" },
    ]);
  });

  it("refuses a blueprint whose handlers do not share one script", () => {
    const broken = structuredClone(blueprint);
    const spend = broken.validators.find((entry) => entry.title === "registry.registry.spend");
    const other = broken.validators.find((entry) => entry.title === "deposit.deposit.mint");
    if (!spend || !other) throw new Error("the blueprint has no registry or deposit");
    spend.compiledCode = other.compiledCode;
    expect(() => blueprintValidators(broken)).toThrow(
      'the handlers of "registry.registry" do not share one script',
    );
  });

  it("refuses a title in another form, or an entry that was not built", () => {
    const preamble = blueprint.preamble;
    expect(() =>
      blueprintValidators({
        preamble,
        validators: [{ title: "registry.mint", compiledCode: "00", hash: "0".repeat(56) }],
      }),
    ).toThrow(/not <module>\.<validator>\.<handler>/);
    expect(() => blueprintValidators({ preamble, validators: [{ title: "a.b.mint" }] })).toThrow(
      /aiken build/,
    );
  });

  it("refuses a name that two validators share", () => {
    const twice = structuredClone(blueprint);
    const mint = twice.validators.find((entry) => entry.title === "deposit.deposit.mint");
    if (!mint) throw new Error("the blueprint has no deposit");
    twice.validators.push({ ...mint, title: "other.deposit.mint" });
    expect(() => findValidator(twice, "deposit")).toThrow(/2 validators named "deposit"/);
    expect(findValidator(twice, "other.deposit").key).toBe("other.deposit");
  });
});

describe("applyParams checks parameters against the blueprint", () => {
  const policy = "ab".repeat(28);

  it("takes parameters by name and gives the same script as in order", () => {
    expect(applyParams(blueprint, "registry", { seed })).toEqual(applyParams(blueprint, "registry", [seed]));
    expect(applyParams(blueprint, "deposit", { registry_policy: bytes(policy) })).toEqual(
      applyParams(blueprint, "deposit.deposit.mint", [bytes(policy)]),
    );
  });

  it.each<[string, () => unknown, RegExp]>([
    [
      "no parameter where one is needed",
      () => applyParams(blueprint, "registry"),
      /registry takes 1 parameter \[seed\], not 0/,
    ],
    [
      "two parameters where one is needed",
      () => applyParams(blueprint, "deposit", [bytes(policy), bytes(policy)]),
      /deposit takes 1 parameter \[registry_policy\], not 2/,
    ],
    [
      "a parameter where none is needed",
      () => applyParams(blueprint, "always_fail", [seed]),
      /always_fail takes 0 parameters \[\], not 1/,
    ],
    [
      "a policy ID where the seed belongs",
      () => applyParams(blueprint, "registry", [bytes(policy)]),
      /parameter seed \(OutputReference\) must be a constructor/,
    ],
    [
      "a seed where the policy ID belongs",
      () => applyParams(blueprint, "deposit", [seed]),
      /parameter registry_policy \(PolicyId\) must be bytes/,
    ],
    [
      "an integer where the policy ID belongs",
      () => applyParams(blueprint, "deposit", [int(1)]),
      /must be bytes/,
    ],
    [
      "a 32-byte policy ID",
      () => applyParams(blueprint, "deposit", [bytes("ab".repeat(32))]),
      /must be a 28-byte policy ID/,
    ],
    [
      "a policy ID in upper case",
      () => applyParams(blueprint, "deposit", [bytes("AB".repeat(28))]),
      /must be bytes in lower-case hexadecimal/,
    ],
    [
      "a parameter under the wrong name",
      () => applyParams(blueprint, "deposit", { registry: bytes(policy) }),
      /deposit takes the parameters \[registry_policy\], not \[registry\]/,
    ],
    [
      "a name too many",
      () =>
        applyParams(blueprint, "deposit", { registry_policy: bytes(policy), deposit_policy: bytes(policy) }),
      /not \[registry_policy, deposit_policy\]/,
    ],
    [
      "no names at all",
      () => applyParams(blueprint, "deposit", {}),
      /deposit takes the parameters \[registry_policy\], not \[\]/,
    ],
  ])("refuses %s", (_, run, message) => {
    expect(run).toThrow(BlueprintError);
    expect(run).toThrow(message);
  });
});

/*
 * The title validator (#20 to #22) is not in plutus.json when this is written. Everything above
 * is driven by the blueprint, so to show it works for a validator with two parameters, here is a
 * blueprint with a stand-in `title`: the deposit policy's compiled code under the title's name,
 * declared with the title's parameters. It is not the title validator, and its hashes mean nothing.
 */
function withStandInTitle(): Blueprint {
  const standIn = structuredClone(blueprint);
  standIn.validators = standIn.validators.filter((entry) => !entry.title.startsWith("title."));
  const deposit = standIn.validators.find((entry) => entry.title === "deposit.deposit.mint");
  if (!deposit) throw new Error("the blueprint has no deposit");
  const policyId = { $ref: "#/definitions/cardano~1assets~1PolicyId" };
  for (const handler of ["mint", "spend", "else"])
    standIn.validators.push({
      ...deposit,
      title: `title.title.${handler}`,
      parameters: [
        { title: "registry_policy", schema: policyId },
        { title: "deposit_policy", schema: policyId },
      ],
    });
  return standIn;
}

describe("a validator with two parameters (a stand-in for title)", () => {
  const standIn = withStandInTitle();
  const registryPolicy = "aa".repeat(28);
  const depositPolicy = "bb".repeat(28);

  it("is found with its parameters in the blueprint's order", () => {
    expect(findValidator(standIn, "title").parameters.map((parameter) => parameter.name)).toEqual([
      "registry_policy",
      "deposit_policy",
    ]);
  });

  it("gives a different script when the two policy IDs are swapped", () => {
    const right = applyParams(standIn, "title", [bytes(registryPolicy), bytes(depositPolicy)]);
    const swapped = applyParams(standIn, "title", [bytes(depositPolicy), bytes(registryPolicy)]);
    expect(swapped.hash).not.toBe(right.hash);
  });

  it("cannot be given its parameters in the wrong order by name", () => {
    const inOrder = applyParams(standIn, "title", [bytes(registryPolicy), bytes(depositPolicy)]);
    expect(
      applyParams(standIn, "title", {
        deposit_policy: bytes(depositPolicy),
        registry_policy: bytes(registryPolicy),
      }),
    ).toEqual(inOrder);
    expect(() => applyParams(standIn, "title", [bytes(registryPolicy)])).toThrow(
      /title takes 2 parameters \[registry_policy, deposit_policy\], not 1/,
    );
  });
});

describe("verifyDeployment", () => {
  it("passes against the committed deployments/preprod.json", () => {
    const deployment = preprod();
    const { scripts, notDeployed } = verifyDeployment(blueprint, deployment);
    expect(scripts.alwaysFail?.hash).toBe(deployment.alwaysFail.scriptHash);
    expect(scripts.alwaysFail?.address).toBe(deployment.alwaysFail.address);
    expect(scripts.registry?.hash).toBe(deployment.registry?.policyId);
    expect(scripts.registry?.address).toBe(deployment.registry?.address);
    expect(scripts.deposit?.hash).toBe(deployment.deposit?.policyId);
    // Whatever else the blueprint holds is not deployed until the file records it.
    for (const name of notDeployed) expect((deployment as Record<string, unknown>)[name]).toBeNull();
  });

  /** Changes the last digit of a hash, or of a bech32 address. */
  const flip = (value: string) => value.slice(0, -1) + (value.endsWith("0") ? "1" : "0");

  const edits: [string, (deployment: Deployment) => void, string[]][] = [
    [
      "alwaysFail.scriptHash",
      (d) => (d.alwaysFail.scriptHash = flip(d.alwaysFail.scriptHash)),
      ["alwaysFail.scriptHash"],
    ],
    [
      "alwaysFail.address",
      (d) => (d.alwaysFail.address = flip(d.alwaysFail.address)),
      ["alwaysFail.address"],
    ],
    [
      "registry.scriptHash",
      (d) => d.registry && (d.registry.scriptHash = flip(d.registry.scriptHash)),
      ["registry.scriptHash"],
    ],
    [
      "registry.policyId",
      (d) => d.registry && (d.registry.policyId = flip(d.registry.policyId)),
      // The deposit policy is applied to the registry policy ID, so its parameter no longer agrees.
      // Differences come in the blueprint's order of validators, which is alphabetical.
      ["deposit.params[0] (registry_policy)", "registry.policyId"],
    ],
    [
      "registry.address",
      (d) => d.registry && (d.registry.address = flip(d.registry.address)),
      ["registry.address"],
    ],
    [
      "registry.blueprintHash",
      (d) => d.registry && (d.registry.blueprintHash = flip(d.registry.blueprintHash)),
      ["registry.blueprintHash"],
    ],
    [
      "registry.assetName",
      (d) => d.registry && (d.registry.assetName = "7265676973747278"),
      ["registry.assetName"],
    ],
    [
      "registry.seed.txHash",
      (d) => d.registry && (d.registry.seed.txHash = flip(d.registry.seed.txHash)),
      ["registry.scriptHash", "registry.policyId", "registry.address"],
    ],
    [
      "registry.seed.outputIndex",
      (d) => d.registry && (d.registry.seed.outputIndex = 1),
      ["registry.scriptHash", "registry.policyId", "registry.address"],
    ],
    [
      "deposit.params[0]",
      (d) => d.deposit && (d.deposit.params = [flip(d.deposit.params[0])]),
      ["deposit.params[0] (registry_policy)", "deposit.scriptHash", "deposit.policyId"],
    ],
    [
      "deposit.scriptHash",
      (d) => d.deposit && (d.deposit.scriptHash = flip(d.deposit.scriptHash)),
      ["deposit.scriptHash"],
    ],
    [
      "deposit.policyId",
      (d) => d.deposit && (d.deposit.policyId = flip(d.deposit.policyId)),
      ["deposit.policyId"],
    ],
    [
      "deposit.blueprintHash",
      (d) => d.deposit && (d.deposit.blueprintHash = flip(d.deposit.blueprintHash)),
      ["deposit.blueprintHash"],
    ],
    ["deposit.assetName", (d) => d.deposit && (d.deposit.assetName = "745553442d45"), ["deposit.assetName"]],
    ["aiken", (d) => (d.aiken = "1.1.23"), ["aiken"]],
    ["traceLevel", (d) => (d.traceLevel = "verbose"), ["traceLevel"]],
  ];

  // These edits are to the registry and the deposit: the file is taken without its title section,
  // which has a test of its own below, so that each edit lists its own fields and no others.
  it.each(edits)("throws when %s is edited, and lists what differs", (_, edit, fields) => {
    const deployment = { ...preprod(), title: null };
    edit(deployment);
    // Still a well-formed file: only the check against the blueprint catches the edit.
    expect(() => parseDeployment(deployment)).not.toThrow();
    let caught: unknown;
    try {
      verifyDeployment(blueprint, deployment);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DeploymentMismatchError);
    const differences = (caught as DeploymentMismatchError).differences;
    expect(differences.map((difference) => difference.field)).toEqual(fields);
    for (const difference of differences) {
      expect(difference.recorded).not.toBe(difference.computed);
      expect((caught as Error).message).toContain(
        `${difference.field}: recorded ${difference.recorded}, computed ${difference.computed}`,
      );
    }
  });

  it("lists every difference, not only the first", () => {
    const deployment = preprod();
    deployment.alwaysFail.scriptHash = "0".repeat(56);
    if (deployment.deposit) deployment.deposit.blueprintHash = "0".repeat(56);
    try {
      verifyDeployment(blueprint, deployment);
      throw new Error("the check passed");
    } catch (error) {
      expect(error).toBeInstanceOf(DeploymentMismatchError);
      expect((error as DeploymentMismatchError).differences.map((difference) => difference.field)).toEqual([
        "alwaysFail.scriptHash",
        "deposit.blueprintHash",
      ]);
    }
  });

  it("throws when a validator changed since it was deployed", () => {
    // The registry's code where the deposit's was: a different, valid script under the old name.
    const changed = structuredClone(blueprint);
    const registry = changed.validators.find((entry) => entry.title === "registry.registry.mint");
    if (!registry) throw new Error("the blueprint has no registry");
    for (const entry of changed.validators)
      if (entry.title.startsWith("deposit."))
        Object.assign(entry, { compiledCode: registry.compiledCode, hash: registry.hash });
    try {
      verifyDeployment(changed, preprod());
      throw new Error("the check passed");
    } catch (error) {
      expect(error).toBeInstanceOf(DeploymentMismatchError);
      expect((error as DeploymentMismatchError).differences.map((difference) => difference.field)).toEqual([
        "deposit.scriptHash",
        "deposit.policyId",
        "deposit.blueprintHash",
      ]);
    }
  });

  it("throws when plutus.json records a hash that is not its code's", () => {
    const edited = structuredClone(blueprint);
    for (const entry of edited.validators)
      if (entry.title.startsWith("always_fail.")) entry.hash = "0".repeat(56);
    try {
      verifyDeployment(edited, preprod());
      throw new Error("the check passed");
    } catch (error) {
      expect((error as DeploymentMismatchError).differences.map((difference) => difference.field)).toEqual([
        "plutus.json always_fail.hash",
      ]);
    }
  });

  it("throws when the file records a validator plutus.json does not have", () => {
    const without = structuredClone(blueprint);
    without.validators = without.validators.filter((entry) => !entry.title.startsWith("deposit."));
    expect(() => verifyDeployment(without, preprod())).toThrow(
      /deposit: recorded a deployed validator, computed no validator "deposit" in plutus\.json/,
    );
  });

  it("throws when deposit is recorded and the registry it depends on is not", () => {
    const deployment = preprod();
    deployment.registry = null;
    expect(() => verifyDeployment(blueprint, deployment)).toThrow(
      /deposit\.params\[0\] \(registry_policy\).*the policy ID of registry, which is not recorded/,
    );
  });

  it("throws when the recorded parameters are too many", () => {
    const deployment = preprod();
    // The schema allows one parameter; a file edited by hand could hold two.
    const deposit = deployment.deposit as unknown as { params: string[] };
    deposit.params = [...deposit.params, "ab".repeat(28)];
    expect(() => verifyDeployment(blueprint, deployment)).toThrow(
      /deposit\.params: recorded .*computed 1 parameters/,
    );
  });

  it("lists the recorded title's parameters too when the registry or the deposit policy ID is edited", () => {
    const fieldsAfter = (edit: (deployment: Deployment) => void): string[] => {
      const deployment = preprod();
      if (deployment.title === null) return [];
      edit(deployment);
      try {
        verifyDeployment(blueprint, deployment);
      } catch (error) {
        return (error as DeploymentMismatchError).differences.map((difference) => difference.field);
      }
      return ["no error"];
    };
    // The title is applied to both policy IDs: a title recorded over another registry or deposit is caught.
    const registry = fieldsAfter((d) => d.registry && (d.registry.policyId = flip(d.registry.policyId)));
    const deposit = fieldsAfter((d) => d.deposit && (d.deposit.policyId = flip(d.deposit.policyId)));
    if (preprod().title !== null) {
      expect(registry).toContain("title.params[0] (registry_policy)");
      expect(deposit).toContain("title.params[1] (deposit_policy)");
    }
  });

  it("passes a file with nothing deployed but the lock address, and says what is not deployed", () => {
    const deployment = { ...preprod(), registry: null, deposit: null, title: null };
    const { scripts, notDeployed } = verifyDeployment(blueprint, deployment);
    expect(Object.keys(scripts)).toEqual(["alwaysFail"]);
    expect(notDeployed).toEqual(expect.arrayContaining(["registry", "deposit"]));
  });

  describe("with a stand-in title in the blueprint", () => {
    const standIn = withStandInTitle();
    // The committed file without its title section: these tests record a stand-in title themselves.
    const base = { ...preprod(), title: null };
    const registryPolicy = base.registry?.policyId ?? "";
    const depositPolicy = base.deposit?.policyId ?? "";
    const title = applyParams(standIn, "title", [bytes(registryPolicy), bytes(depositPolicy)]);
    const recorded = () => ({
      params: [registryPolicy, depositPolicy],
      scriptHash: title.hash,
      policyId: title.hash,
      address: enterpriseScriptAddress(title.code, 0),
      blueprintHash: title.blueprintHash,
    });

    it("leaves title among the validators not deployed while the file records none", () => {
      expect(verifyDeployment(standIn, base).notDeployed).toEqual(["title"]);
    });

    it("passes when the file records what the blueprint gives", () => {
      const { scripts, notDeployed } = verifyDeployment(standIn, { ...base, title: recorded() });
      expect(scripts.title?.hash).toBe(title.hash);
      expect(notDeployed).toEqual([]);
    });

    it("works out the parameters from the other validators when the file lists none", () => {
      const unlisted: Record<string, unknown> = recorded();
      delete unlisted.params;
      expect(verifyDeployment(standIn, { ...base, title: unlisted }).scripts.title?.hash).toBe(title.hash);
    });

    it.each<[string, (title: ReturnType<typeof recorded>) => void, string[]]>([
      ["its policy ID is edited", (t) => (t.policyId = "0".repeat(56)), ["title.policyId"]],
      ["its address is edited", (t) => (t.address = base.alwaysFail.address), ["title.address"]],
      [
        "its two parameters are swapped",
        (t) => t.params.reverse(),
        [
          "title.params[0] (registry_policy)",
          "title.params[1] (deposit_policy)",
          "title.scriptHash",
          "title.policyId",
          "title.address",
        ],
      ],
      [
        "its deposit policy is not the recorded deposit's",
        (t) => (t.params[1] = "cd".repeat(28)),
        ["title.params[1] (deposit_policy)", "title.scriptHash", "title.policyId", "title.address"],
      ],
    ])("throws when %s", (_, edit, fields) => {
      const edited = recorded();
      edit(edited);
      try {
        verifyDeployment(standIn, { ...base, title: edited });
        throw new Error("the check passed");
      } catch (error) {
        expect(error).toBeInstanceOf(DeploymentMismatchError);
        expect((error as DeploymentMismatchError).differences.map((difference) => difference.field)).toEqual(
          fields,
        );
      }
    });

    it("throws when title records neither a script hash nor a policy ID", () => {
      expect(() =>
        verifyDeployment(standIn, { ...base, title: { params: [registryPolicy, depositPolicy] } }),
      ).toThrow(/title\.scriptHash: recorded nothing/);
    });

    it("throws when a recorded parameter is not a policy ID at all", () => {
      const edited = { ...recorded(), params: [registryPolicy, "cd".repeat(32)] };
      try {
        verifyDeployment(standIn, { ...base, title: edited });
        throw new Error("the check passed");
      } catch (error) {
        expect(error).toBeInstanceOf(DeploymentMismatchError);
        const { differences } = error as DeploymentMismatchError;
        expect(differences.map((difference) => difference.field)).toEqual([
          "title.params[1] (deposit_policy)",
          "title.params",
        ]);
        expect(differences[1]?.computed).toMatch(/deposit_policy \(PolicyId\) must be a 28-byte policy ID/);
      }
    });

    it("throws when a recorded parameter is not text", () => {
      const edited = { ...recorded(), params: [registryPolicy, 5] };
      expect(() => verifyDeployment(standIn, { ...base, title: edited })).toThrow(
        /title\.params\[1\] \(deposit_policy\): recorded 5, computed/,
      );
    });

    it("throws when the file records title and plutus.json has none", () => {
      const without = structuredClone(standIn);
      without.validators = without.validators.filter((entry) => !entry.title.startsWith("title."));
      expect(() => verifyDeployment(without, { ...base, title: recorded() })).toThrow(
        /title: recorded a deployed validator, computed no validator "title" in plutus\.json/,
      );
    });
  });
});

describe("verifyDeployment refuses a parameter it cannot work out, rather than guess", () => {
  /** A stand-in validator `vault` with one parameter of the given name and type. */
  function withVault(name: string, schema: Record<string, unknown>): Blueprint {
    const standIn = structuredClone(blueprint);
    const deposit = standIn.validators.find((entry) => entry.title === "deposit.deposit.mint");
    if (!deposit) throw new Error("the blueprint has no deposit");
    standIn.validators.push({
      ...deposit,
      title: "vault.vault.spend",
      parameters: [{ title: name, schema }],
    });
    return standIn;
  }
  const vault = { scriptHash: "0".repeat(56) };
  const file = (extra: Record<string, unknown>) => ({ ...preprod(), ...extra }) as Deployment;

  it("an integer parameter", () => {
    const standIn = withVault("limit", { $ref: "#/definitions/Int" });
    expect(findValidator(standIn, "vault").parameters).toEqual([
      { name: "limit", kind: "integer", type: "Int" },
    ]);
    expect(() => verifyDeployment(standIn, file({ vault: { ...vault, params: [5] } }))).toThrow(
      /vault\.params\[0\] \(limit\): recorded 5, computed a parameter of type Int, which this check cannot read/,
    );
  });

  it("a parameter whose type the blueprint does not define", () => {
    const standIn = withVault("anything", { $ref: "#/definitions/Data" });
    expect(findValidator(standIn, "vault").parameters[0]?.kind).toBe("other");
    expect(() => verifyDeployment(standIn, file({ vault }))).toThrow(/vault\.params\[0\] \(anything\)/);
  });

  it("bytes that no other validator explains and the file does not list", () => {
    const standIn = withVault("owner", { $ref: "#/definitions/aiken~1crypto~1VerificationKeyHash" });
    expect(() => verifyDeployment(standIn, file({ vault }))).toThrow(
      /vault\.params\[0\] \(owner\): recorded nothing, computed bytes in hexadecimal/,
    );
  });

  it("but takes such bytes when the file lists them", () => {
    const standIn = withVault("owner", { $ref: "#/definitions/aiken~1crypto~1VerificationKeyHash" });
    const owner = "ab".repeat(28);
    const script = applyParams(standIn, "vault", [bytes(owner)]);
    const { scripts } = verifyDeployment(
      standIn,
      file({ vault: { scriptHash: script.hash, params: [owner] } }),
    );
    expect(scripts.vault?.hash).toBe(script.hash);
  });

  it("a seed that the file does not record", () => {
    const deployment = preprod();
    const registry = deployment.registry as unknown as Record<string, unknown>;
    delete registry.seed;
    expect(() => verifyDeployment(blueprint, deployment)).toThrow(
      /registry\.seed: recorded nothing, computed an output reference/,
    );
  });
});

describe("loading the deployment file", () => {
  it("loads the repository's file for a network", () => {
    expect(deploymentPath("preprod")).toBe(preprodJson);
    expect(loadDeployment("preprod")).toEqual(preprod());
  });

  it("refuses a file written for another network", () => {
    const path = scratchFile("as-devnet.json", preprod());
    expect(() => loadDeployment("devnet", path)).toThrow(/is for preprod, not devnet/);
  });

  it("refuses a missing file and a file in another form", () => {
    expect(() => loadDeployment("preprod", join(scratch, "absent.json"))).toThrow(
      /cannot read the deployment file/,
    );
    const path = scratchFile("extra.json", { ...preprod(), mainnet: true });
    expect(() => loadDeployment("preprod", path)).toThrow(BlueprintError);
    expect(() => loadDeployment("preprod", path)).toThrow(/not in the expected form/);
  });
});

describe("start-up: a service loads, checks, and stops on a difference", () => {
  const edited = () => {
    const deployment = preprod();
    if (deployment.registry) deployment.registry.policyId = "0".repeat(56);
    return scratchFile("edited.json", deployment);
  };

  it("gives the blueprint, the deployment and the checked scripts", () => {
    const { deployment, verified } = loadVerifiedDeployment("preprod");
    expect(verified.scripts.registry?.hash).toBe(deployment.registry?.policyId);
  });

  it("throws before anything is returned when one recorded hash was edited", () => {
    expect(() => loadVerifiedDeployment("preprod", { deployment: edited() })).toThrow(
      DeploymentMismatchError,
    );
  });

  it("the command ends with status 0 on the committed files and prints what it checked", () => {
    const out: string[] = [];
    const err: string[] = [];
    const status = verifyDeploymentCli(["--network", "preprod"], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(status).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("deployments/preprod.json matches plutus.json");
    expect(out.join("\n")).toContain(
      `registry: ${preprod().registry?.policyId} at ${preprod().registry?.address}`,
    );
  });

  it("the command ends with status 1 and names the field when one recorded hash was edited", () => {
    const out: string[] = [];
    const err: string[] = [];
    const status = verifyDeploymentCli(["--network", "preprod", "--deployment", edited()], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(status).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      `registry.policyId: recorded ${"0".repeat(56)}, computed ${preprod().registry?.policyId}`,
    );
  });

  it("the command ends with status 1 when a file is missing", () => {
    const err: string[] = [];
    const io = { out: () => undefined, err: (line: string) => err.push(line) };
    expect(
      verifyDeploymentCli(["--network", "preprod", "--blueprint", join(scratch, "absent.json")], io),
    ).toBe(1);
    expect(
      verifyDeploymentCli(["--network", "devnet", "--deployment", join(scratch, "absent.json")], io),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/cannot read the blueprint/);
  });

  it.each<[string, string[]]>([
    ["no network", []],
    ["mainnet", ["--network", "mainnet"]],
    ["an unknown option", ["--network", "preprod", "--force"]],
  ])("the command ends with status 2 and its usage for %s", (_, argv) => {
    const err: string[] = [];
    expect(verifyDeploymentCli(argv, { out: () => undefined, err: (line) => err.push(line) })).toBe(2);
    expect(err[0]).toMatch(/^usage: verify-deployment --network preprod\|devnet/);
  });

  it("accepts the lone -- that pnpm passes through", () => {
    expect(
      verifyDeploymentCli(["--", "--network", "preprod"], { out: () => undefined, err: () => undefined }),
    ).toBe(0);
  });
});
