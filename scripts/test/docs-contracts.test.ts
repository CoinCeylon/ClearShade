import type { Deployment } from "@clearshade/cardano";
import { describe, expect, it } from "vitest";

import {
  aikenTests,
  assetText,
  definitionKey,
  DocBlueprintSchema,
  LOOPHOLE_RULES,
  namedLoopholeTests,
  renderBlueprint,
  renderDeployed,
  renderMidnightDeployment,
  renderTests,
  shortName,
  typeName,
} from "../src/docs/contracts.js";
import { fixtureBlueprint, HASH } from "./docs-fixtures.js";

const parsed = () => DocBlueprintSchema.parse(fixtureBlueprint());

describe("renderBlueprint", () => {
  it("renders the fixture: one validator, its parameter, and a datum resolved through its $ref", () => {
    expect(renderBlueprint(parsed())).toBe(
      [
        "From `contracts/cardano/plutus.json`: demo/vault 0.0.1, Plutus V3, compiled by Aiken v1.1.24+bacbeb3.",
        "",
        "### `vault`",
        "",
        `Script hash in the blueprint, **before** parameters are applied: \`${HASH}\`. This is not the deployed hash: see the table of what is deployed.`,
        "",
        "| Parameter | Type |",
        "| --- | --- |",
        "| `owner` | `VerificationKeyHash` |",
        "",
        "| Handler | Datum | Redeemer |",
        "| --- | --- | --- |",
        "| `spend` | `VaultDatum` | `Action` |",
        "| `else` | — | — |",
        "",
        "### Types",
        "",
        "A constructor's index and the order of its fields are the on-chain data format.",
        "",
        "#### `Action`",
        "",
        "| Constructor (index) | Field | Type | Note |",
        "| --- | --- | --- | --- |",
        "| `Open` (0) | — | — |  |",
        "| `Close` (1) | (field 0) | `Int` |  |",
        "",
        "#### `VaultDatum`",
        "",
        "What the vault holds, and for whom.",
        "",
        "| Constructor (index) | Field | Type | Note |",
        "| --- | --- | --- | --- |",
        "| `VaultDatum` (0) | `owner` | `VerificationKeyHash` | May open \\| close the vault. |",
        "|  | `amount` | `Int` |  |",
        "",
        "#### Plain types",
        "",
        "| Type | On chain |",
        "| --- | --- |",
        "| `Int` | integer |",
        "| `VerificationKeyHash` | bytes |",
      ].join("\n"),
    );
  });

  it("says a validator without parameters has none, and does not call its hash undeployed", () => {
    const blueprint = fixtureBlueprint();
    const validators = blueprint.validators.map((validator) => ({ ...validator, parameters: [] }));
    const text = renderBlueprint(DocBlueprintSchema.parse({ ...blueprint, validators }));
    expect(text).toContain(`are applied: \`${HASH}\`.\n\nNo parameters.\n\n| Handler |`);
    expect(text).not.toContain("This is not the deployed hash");
    expect(text).not.toContain("| Parameter | Type |");
  });

  it("orders validators by name, whatever the order in the blueprint", () => {
    const blueprint = fixtureBlueprint();
    const other = {
      title: "a.zebra.mint",
      redeemer: { schema: {} },
      compiledCode: "00",
      hash: "cd".repeat(28),
    };
    const before = { ...other, title: "a.Apple.mint" };
    const text = renderBlueprint(
      DocBlueprintSchema.parse({ ...blueprint, validators: [other, ...blueprint.validators, before] }),
    );
    const order = [...text.matchAll(/^### `(.+)`$/gm)].map((match) => match[1]);
    expect(order).toEqual(["Apple", "vault", "zebra"]);
  });

  it("uses the constructor's own index, not its position in the list", () => {
    const blueprint = fixtureBlueprint();
    const [open, close] = blueprint.definitions["demo/types/Action"].anyOf;
    blueprint.definitions["demo/types/Action"].anyOf = [close, open].map((constructor) => constructor!);
    const text = renderBlueprint(DocBlueprintSchema.parse(blueprint));
    expect(text).toContain("| `Close` (1) | (field 0) | `Int` |  |\n| `Open` (0) | — | — |  |");
  });

  it("falls back to the position for a constructor without an index or a title", () => {
    const blueprint = fixtureBlueprint();
    const text = renderBlueprint(
      DocBlueprintSchema.parse({
        ...blueprint,
        definitions: { ...blueprint.definitions, "demo/Bare": { anyOf: [{ fields: [] }, { fields: [] }] } },
      }),
    );
    expect(text).toContain(
      "#### `Bare`\n\n| Constructor (index) | Field | Type | Note |\n| --- | --- | --- | --- |\n| `constructor 0` (0) | — | — |  |\n| `constructor 1` (1) | — | — |  |",
    );
  });

  it("leaves out the types sections when the blueprint defines nothing", () => {
    const blueprint = fixtureBlueprint();
    const text = renderBlueprint(
      DocBlueprintSchema.parse({
        ...blueprint,
        validators: [{ title: "a.plain.mint", redeemer: { schema: {} }, hash: HASH }],
        definitions: {},
      }),
    );
    expect(text).not.toContain("### Types");
    expect(text).not.toContain("#### Plain types");
    expect(text).toContain("| `mint` | — | — |");
  });

  it("names a parameter without a title by its position", () => {
    const blueprint = fixtureBlueprint();
    const validators = blueprint.validators.map((validator) => ({
      ...validator,
      parameters: [{ schema: { $ref: "#/definitions/Int" } }],
    }));
    expect(renderBlueprint(DocBlueprintSchema.parse({ ...blueprint, validators }))).toContain(
      "| `parameter 0` | `Int` |",
    );
  });

  it("refuses a reference to a type the blueprint does not define", () => {
    const blueprint = fixtureBlueprint();
    const definitions = Object.fromEntries(
      Object.entries(blueprint.definitions).filter(([key]) => key !== "Int"),
    );
    expect(() => renderBlueprint(DocBlueprintSchema.parse({ ...blueprint, definitions }))).toThrow(
      'The blueprint refers to "Int" but does not define it.',
    );
  });

  it("refuses handlers of one validator with different hashes", () => {
    const blueprint = fixtureBlueprint();
    const [spend, other] = blueprint.validators;
    const validators = [spend, { ...other, hash: "cd".repeat(28) }];
    expect(() => renderBlueprint(DocBlueprintSchema.parse({ ...blueprint, validators }))).toThrow(
      'The handlers of "vault" do not share one script hash.',
    );
  });

  it.each(["vault.spend", "a.b.c.d", ".vault.spend", "vault..spend", "a.vault."])(
    "refuses the validator title %j",
    (title) => {
      const blueprint = fixtureBlueprint();
      const validators = [{ title, hash: HASH }];
      expect(() => renderBlueprint(DocBlueprintSchema.parse({ ...blueprint, validators }))).toThrow(
        `Unexpected validator title "${title}"`,
      );
    },
  );

  it("refuses a blueprint whose hash is not 28 bytes of hex", () => {
    const blueprint = fixtureBlueprint();
    for (const hash of [HASH.slice(2), `${HASH}ab`, HASH.toUpperCase()]) {
      const validators = [{ title: "a.b.mint", hash }];
      expect(DocBlueprintSchema.safeParse({ ...blueprint, validators }).success).toBe(false);
    }
  });
});

describe("type names", () => {
  const { definitions } = parsed();

  it("reads a JSON pointer to a definition", () => {
    expect(definitionKey("#/definitions/cardano~1assets~1PolicyId")).toBe("cardano/assets/PolicyId");
    expect(definitionKey("#/definitions/a~0b~1c")).toBe("a~b/c");
    expect(definitionKey("#/definitions/a~01")).toBe("a~1");
    expect(() => definitionKey("#/components/schemas/Title")).toThrow("Not a reference to a definition");
  });

  it("drops module paths and spaces out type arguments", () => {
    expect(shortName("Pairs<aiken/crypto/VerificationKeyHash,ByteArray>")).toBe(
      "Pairs<VerificationKeyHash, ByteArray>",
    );
    expect(shortName("List<clearshade/types/Pledge>")).toBe("List<Pledge>");
    expect(shortName("Option<cardano/transaction/OutputReference>")).toBe("Option<OutputReference>");
    expect(shortName("Int")).toBe("Int");
  });

  it("names inline types", () => {
    expect(typeName({ dataType: "bytes" }, definitions)).toBe("ByteArray");
    expect(typeName({ dataType: "integer" }, definitions)).toBe("Int");
    expect(typeName({ dataType: "list", items: { $ref: "#/definitions/Int" } }, definitions)).toBe(
      "List<Int>",
    );
    expect(typeName({ dataType: "list" }, definitions)).toBe("List<Data>");
    expect(
      typeName(
        { dataType: "list", items: [{ dataType: "bytes" }, { $ref: "#/definitions/Int" }] },
        definitions,
      ),
    ).toBe("(ByteArray, Int)");
    expect(
      typeName(
        { dataType: "map", keys: { dataType: "bytes" }, values: { dataType: "integer" } },
        definitions,
      ),
    ).toBe("Pairs<ByteArray, Int>");
    expect(typeName({ dataType: "map" }, definitions)).toBe("Pairs<Data, Data>");
    expect(typeName({}, definitions)).toBe("Data");
    expect(typeName({ title: "Data", description: "Any Plutus data." }, definitions)).toBe("Data");
    expect(typeName({ title: "Bool", anyOf: [] }, definitions)).toBe("Bool");
    expect(typeName({ anyOf: [] }, definitions)).toBe("(inline type)");
    expect(typeName({ dataType: "constructor", title: "Unit" }, definitions)).toBe("Unit");
    expect(typeName({ dataType: "#boolean" }, definitions)).toBe("#boolean");
  });

  it("describes plain types by what they are on chain", () => {
    const blueprint = fixtureBlueprint();
    const text = renderBlueprint(
      DocBlueprintSchema.parse({
        ...blueprint,
        definitions: {
          ...blueprint.definitions,
          Data: { title: "Data", description: "Any Plutus data." },
          "List<Int>": { dataType: "list", items: { $ref: "#/definitions/Int" } },
          "List<Any>": { dataType: "list" },
          "Tuple<Int,ByteArray>": {
            dataType: "list",
            items: [{ $ref: "#/definitions/Int" }, { dataType: "bytes" }],
          },
          "Pairs<Int,Int>": {
            dataType: "map",
            keys: { $ref: "#/definitions/Int" },
            values: { dataType: "bytes" },
          },
          "Pairs<Any,Any>": { dataType: "map" },
        },
      }),
    );
    expect(text).toContain(
      [
        "| `Data` | any Plutus data |",
        "| `Int` | integer |",
        "| `List<Any>` | list of `Data` |",
        "| `List<Int>` | list of `Int` |",
        "| `Pairs<Any, Any>` | map from `Data` to `Data`, in the order given |",
        "| `Pairs<Int, Int>` | map from `Int` to `ByteArray`, in the order given |",
        "| `Tuple<Int, ByteArray>` | tuple of `Int`, `ByteArray` |",
        "| `VerificationKeyHash` | bytes |",
      ].join("\n"),
    );
  });

  it("orders two types with the same short name by their full names", () => {
    const blueprint = fixtureBlueprint();
    const text = renderBlueprint(
      DocBlueprintSchema.parse({
        ...blueprint,
        definitions: { "z/Same": { dataType: "bytes" }, "a/Same": { dataType: "integer" } },
        validators: [{ title: "a.plain.mint", hash: HASH }],
      }),
    );
    expect(text).toContain("| `Same` | integer |\n| `Same` | bytes |");
  });
});

/* What is deployed */

const TX = (byte: string) => byte.repeat(32);
const REGISTRY_HASH = "1a".repeat(28);
const DEPOSIT_HASH = "2b".repeat(28);
const REGISTRY_ADDRESS = `addr_test1w${"r".repeat(53)}`;
const FAIL_ADDRESS = `addr_test1w${"f".repeat(53)}`;

function deployment(network: Deployment["network"] = "preprod"): Deployment {
  return {
    network,
    networkId: 0,
    aiken: "1.1.24",
    traceLevel: "silent",
    alwaysFail: { scriptHash: "0f".repeat(28), address: FAIL_ADDRESS },
    registry: {
      seed: { txHash: TX("5e"), outputIndex: 3 },
      scriptHash: REGISTRY_HASH,
      policyId: REGISTRY_HASH,
      address: REGISTRY_ADDRESS,
      assetName: "7265676973747279",
      blueprintHash: "9c".repeat(28),
      bootstrapTx: TX("b0"),
      referenceScript: { txHash: TX("c1"), outputIndex: 0 },
    },
    deposit: {
      params: [REGISTRY_HASH],
      scriptHash: DEPOSIT_HASH,
      policyId: DEPOSIT_HASH,
      assetName: "745553442d44",
      blueprintHash: "9d".repeat(28),
      referenceScript: { txHash: TX("d2"), outputIndex: 1 },
    },
    title: null,
  };
}

const EXPLORER = "https://preprod.cardanoscan.io";

describe("renderDeployed", () => {
  it("prints the hashes, addresses and transactions of the deployment file, with explorer links on Preprod", () => {
    expect(renderDeployed(deployment(), "deployments/preprod.json")).toBe(
      [
        "From `deployments/preprod.json`: network `preprod` (network ID 0), built with Aiken 1.1.24 at trace level `silent`.",
        "",
        "| Validator | Script hash (also the policy ID) | Address | Reference script UTxO | Parameters applied |",
        "| --- | --- | --- | --- | --- |",
        `| \`always_fail\` | \`${"0f".repeat(28)}\` | [\`${FAIL_ADDRESS}\`](${EXPLORER}/address/${FAIL_ADDRESS}) | — | none |`,
        `| \`registry\` | \`${REGISTRY_HASH}\` | [\`${REGISTRY_ADDRESS}\`](${EXPLORER}/address/${REGISTRY_ADDRESS}) | [\`${TX("c1")}\`](${EXPLORER}/transaction/${TX("c1")}) #0 | \`seed\` = [\`${TX("5e")}\`](${EXPLORER}/transaction/${TX("5e")}) #3 |`,
        `| \`deposit\` | \`${DEPOSIT_HASH}\` | — (minting policy only) | [\`${TX("d2")}\`](${EXPLORER}/transaction/${TX("d2")}) #1 | \`registry_policy\` = \`${REGISTRY_HASH}\` |`,
        "| `title` | Not deployed yet | — | — | — |",
        "",
        "| Token | Policy ID | Asset name | Note |",
        "| --- | --- | --- | --- |",
        `| Registry auth NFT | \`${REGISTRY_HASH}\` | \`7265676973747279\` ("registry") | Minted once, in [\`${TX("b0")}\`](${EXPLORER}/transaction/${TX("b0")}) |`,
        `| tUSD-D | \`${DEPOSIT_HASH}\` | \`745553442d44\` ("tUSD-D") | Test token without value |`,
      ].join("\n"),
    );
  });

  it("never prints a blueprint hash, which is the script before its parameters", () => {
    const text = renderDeployed(deployment(), "deployments/preprod.json");
    expect(text).not.toContain("9c".repeat(28));
    expect(text).not.toContain("9d".repeat(28));
  });

  it("links nothing on the local devnet, which has no public explorer", () => {
    const text = renderDeployed(deployment("devnet"), "deployments/devnet.json");
    expect(text).toContain("From `deployments/devnet.json`: network `devnet` (network ID 0)");
    expect(text).not.toContain("https://");
    expect(text).toContain(
      `| \`registry\` | \`${REGISTRY_HASH}\` | \`${REGISTRY_ADDRESS}\` | \`${TX("c1")}\` #0 |`,
    );
    expect(text).toContain(`Minted once, in \`${TX("b0")}\` |`);
  });

  it("says what is not deployed, and leaves out the token table when there is no token", () => {
    const text = renderDeployed(
      { ...deployment(), registry: null, deposit: null },
      "deployments/preprod.json",
    );
    expect(text).toContain("| `registry` | Not deployed yet | — | — | — |");
    expect(text).toContain("| `deposit` | Not deployed yet | — | — | — |");
    expect(text).toContain("| `title` | Not deployed yet | — | — | — |");
    expect(text).not.toContain("| Token |");
  });

  it("lists only the tokens whose policy is deployed", () => {
    const text = renderDeployed({ ...deployment(), deposit: null }, "deployments/preprod.json");
    expect(text).toContain("| Registry auth NFT |");
    expect(text).not.toContain("tUSD-D");
  });

  it("shows the title's hash and address once the deployment file has them", () => {
    const address = `addr_test1w${"t".repeat(53)}`;
    const text = renderDeployed(
      { ...deployment(), title: { scriptHash: "3c".repeat(28), address } },
      "deployments/preprod.json",
    );
    expect(text).toContain(
      `| \`title\` | \`${"3c".repeat(28)}\` | [\`${address}\`](${EXPLORER}/address/${address}) | see the deployment file | see the deployment file |`,
    );
    expect(text).not.toContain("| `title` | Not deployed yet");
  });

  it("points to the file for a title entry in a shape it does not know", () => {
    const text = renderDeployed({ ...deployment(), title: { hash: 1 } }, "deployments/preprod.json");
    expect(text).toContain("| `title` | see the deployment file | see the deployment file |");
  });

  it("shows an asset name as text only when all of it is printable", () => {
    expect(assetText("7265676973747279")).toBe("registry");
    expect(assetText("745553442d44")).toBe("tUSD-D");
    expect(assetText("207e")).toBe(" ~");
    expect(assetText("")).toBeNull();
    expect(assetText("721f")).toBeNull();
    expect(assetText("727f")).toBeNull();
    expect(assetText("72ff")).toBeNull();
    const text = renderDeployed(
      { ...deployment(), deposit: { ...deployment().deposit!, assetName: "00ff" } },
      "deployments/preprod.json",
    );
    expect(text).toContain(`| tUSD-D | \`${DEPOSIT_HASH}\` | \`00ff\` | Test token without value |`);
  });
});

/* Tests */

const design = [
  "| Kind | Tests |",
  "| --- | --- |",
  "| Unit | `not_this_one` |",
  "| Loophole tests (named) | `mint_into_wallet_fails`, `brand_new_rule_fails`, `fake_registry_ignored` |",
].join("\n");

describe("the tests table", () => {
  it("finds the tests declared in Aiken sources, in the order of the paths", () => {
    const sources = [
      {
        path: "validators/b.ak",
        text: [
          "test spend_ok() {",
          "  True",
          "}",
          "",
          "test spend_fails() fail {",
          "  False",
          "}",
          "// test commented_out() {",
          "  test indented() {",
          "fn test_helper() {",
          "test prop_holds(n via fuzz.int()) {",
          "pub fn latest() { }",
        ].join("\n"),
      },
      { path: "lib/a.ak", text: "test first_2() {\n}\ntestimony() {}\ntest  spaced () {\n}" },
    ];
    expect(aikenTests(sources)).toEqual([
      { name: "first_2", path: "lib/a.ak" },
      { name: "spaced", path: "lib/a.ak" },
      { name: "spend_ok", path: "validators/b.ak" },
      { name: "spend_fails", path: "validators/b.ak" },
      { name: "prop_holds", path: "validators/b.ak" },
    ]);
    expect(sources.map((source) => source.path)).toEqual(["validators/b.ak", "lib/a.ak"]);
  });

  it("reads the named loophole tests from their row in DESIGN, in its order", () => {
    expect(namedLoopholeTests(design)).toEqual([
      "mint_into_wallet_fails",
      "brand_new_rule_fails",
      "fake_registry_ignored",
    ]);
  });

  it("fails when DESIGN has no such row, or the row names no test", () => {
    expect(() => namedLoopholeTests("| Unit | `a_test` |")).toThrow("has no row of named loophole tests");
    expect(() => namedLoopholeTests("| Loophole tests (named) | to be written |")).toThrow(
      "names no loophole test",
    );
  });

  it("marks each named test as written or not, and lists every test by file", () => {
    const tests = [
      { name: "fake_registry_ignored", path: "lib/tests/title.ak" },
      { name: "other_ok", path: "lib/tests/title.ak" },
      { name: "wired", path: "validators/title.ak" },
    ];
    expect(renderTests(tests, namedLoopholeTests(design))).toBe(
      [
        "**Named loophole tests (DESIGN §5.7):** 1 of 3 are in the Aiken sources.",
        "",
        "| Test | Rule it proves | Threat (§12.1) | State |",
        "| --- | --- | --- | --- |",
        "| `mint_into_wallet_fails` | Mint-time invariant: a title is minted only into the title script | T1 | Not written yet |",
        "| `brand_new_rule_fails` | Not described here yet | — | Not written yet |",
        "| `fake_registry_ignored` | The registry is found only by its auth NFT | T4 | Written: `lib/tests/title.ak` |",
        "",
        "**Every test in the Aiken sources:** 3. `aiken check` runs them all.",
        "",
        "| File | Tests | Names |",
        "| --- | --- | --- |",
        "| `lib/tests/title.ak` | 2 | `fake_registry_ignored`, `other_ok` |",
        "| `validators/title.ak` | 1 | `wired` |",
      ].join("\n"),
    );
  });

  it("describes every rule with text and a threat that is a number from §12.1 or a dash", () => {
    for (const [name, { rule, threat }] of Object.entries(LOOPHOLE_RULES)) {
      expect(rule.length, name).toBeGreaterThan(10);
      expect(threat, name).toMatch(/^(—|T\d{1,2}(, T\d{1,2})*)$/);
    }
  });
});

describe("renderMidnightDeployment", () => {
  it("says the contract is not deployed while there is no file", () => {
    expect(renderMidnightDeployment(null, "deployments/midnight-preview.json")).toBe(
      "Not deployed yet: `deployments/midnight-preview.json` does not exist.",
    );
  });

  it("lists the plain values of the file and skips the nested ones", () => {
    expect(
      renderMidnightDeployment(
        {
          network: "preview",
          contractAddress: "0200abcd",
          deployedAtBlock: 12,
          nested: { a: 1 },
          flag: true,
        },
        "deployments/midnight-preview.json",
      ),
    ).toBe(
      [
        "From `deployments/midnight-preview.json`:",
        "",
        "| Field | Value |",
        "| --- | --- |",
        "| `network` | `preview` |",
        "| `contractAddress` | `0200abcd` |",
        "| `deployedAtBlock` | `12` |",
      ].join("\n"),
    );
  });

  it("points to the file when it holds nothing plain", () => {
    expect(renderMidnightDeployment({ nested: {} }, "deployments/midnight-preview.json")).toBe(
      "`deployments/midnight-preview.json` exists but holds no plain values to show. Read the file.",
    );
  });

  it("refuses a file that is not an object", () => {
    expect(() => renderMidnightDeployment("0200abcd", "deployments/midnight-preview.json")).toThrow();
  });
});
