import type { Deployment, OutRef } from "@clearshade/cardano";
import { z } from "zod";

import { byText, cell, table } from "./markers.js";

/*
 * The generated parts of docs/CONTRACTS.md (#52):
 *   - what is deployed, from deployments/preprod.json;
 *   - each validator's parameters, datum and redeemer types, from the CIP-57 blueprint
 *     (contracts/cardano/plutus.json), with every `$ref` resolved from its `definitions`;
 *   - the tests found in the Aiken sources, and which of the tests DESIGN §5.7 names exist.
 *
 * Deployed hashes, policy IDs and addresses are taken from the deployment file only. The `hash`
 * in the blueprint is the script before its parameters are applied, and is printed as such.
 *
 * Nothing here reads the network or the clock: the same inputs give the same text.
 */

/* The blueprint, as far as the documents need it */

export interface TypeSchema {
  $ref?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  dataType?: string | undefined;
  anyOf?: TypeSchema[] | undefined;
  /** One schema for a list; several for a tuple. */
  items?: TypeSchema | TypeSchema[] | undefined;
  keys?: TypeSchema | undefined;
  values?: TypeSchema | undefined;
  index?: number | undefined;
  fields?: TypeSchema[] | undefined;
}

const TypeSchemaSchema: z.ZodType<TypeSchema> = z.lazy(() =>
  z.object({
    $ref: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    dataType: z.string().optional(),
    anyOf: z.array(TypeSchemaSchema).optional(),
    items: z.union([TypeSchemaSchema, z.array(TypeSchemaSchema)]).optional(),
    keys: TypeSchemaSchema.optional(),
    values: TypeSchemaSchema.optional(),
    index: z.number().int().optional(),
    fields: z.array(TypeSchemaSchema).optional(),
  }),
);

const ArgumentSchema = z.object({ title: z.string().optional(), schema: TypeSchemaSchema });

export const DocBlueprintSchema = z.object({
  preamble: z.object({
    title: z.string(),
    version: z.string(),
    plutusVersion: z.string(),
    compiler: z.object({ name: z.string(), version: z.string() }),
  }),
  validators: z.array(
    z.object({
      title: z.string(),
      datum: ArgumentSchema.optional(),
      redeemer: ArgumentSchema.optional(),
      parameters: z.array(ArgumentSchema).optional(),
      hash: z.string().regex(/^[0-9a-f]{56}$/),
    }),
  ),
  definitions: z.record(z.string(), TypeSchemaSchema).default({}),
});
export type DocBlueprint = z.infer<typeof DocBlueprintSchema>;
type Definitions = DocBlueprint["definitions"];

/* Type names */

/** `#/definitions/cardano~1assets~1PolicyId` → `cardano/assets/PolicyId` (a JSON pointer, RFC 6901). */
export function definitionKey(ref: string): string {
  const prefix = "#/definitions/";
  if (!ref.startsWith(prefix)) throw new Error(`Not a reference to a definition: ${ref}`);
  return ref.slice(prefix.length).replaceAll("~1", "/").replaceAll("~0", "~");
}

/** `Pairs<aiken/crypto/VerificationKeyHash,ByteArray>` → `Pairs<VerificationKeyHash, ByteArray>`. */
export function shortName(key: string): string {
  return key.replace(/(?:[a-z_][a-z0-9_]*\/)+/g, "").replace(/,\s*/g, ", ");
}

function definition(definitions: Definitions, ref: string): { key: string; schema: TypeSchema } {
  const key = definitionKey(ref);
  const schema = definitions[key];
  if (!schema) throw new Error(`The blueprint refers to "${key}" but does not define it.`);
  return { key, schema };
}

/** How a type is written in the document. A reference is resolved, so a missing definition fails. */
export function typeName(schema: TypeSchema, definitions: Definitions): string {
  if (schema.$ref !== undefined) return shortName(definition(definitions, schema.$ref).key);
  switch (schema.dataType) {
    case "bytes":
      return "ByteArray";
    case "integer":
      return "Int";
    case "list": {
      const { items } = schema;
      if (Array.isArray(items)) return `(${items.map((item) => typeName(item, definitions)).join(", ")})`;
      return `List<${items ? typeName(items, definitions) : "Data"}>`;
    }
    case "map":
      return `Pairs<${schema.keys ? typeName(schema.keys, definitions) : "Data"}, ${
        schema.values ? typeName(schema.values, definitions) : "Data"
      }>`;
    case undefined:
      // An empty schema: any Plutus data.
      if (!schema.anyOf) return "Data";
      return schema.title ?? "(inline type)";
    default:
      return schema.title ?? schema.dataType;
  }
}

/** What a type that is not a set of constructors is on chain. */
function plainForm(schema: TypeSchema, definitions: Definitions): string {
  switch (schema.dataType) {
    case "bytes":
      return "bytes";
    case "integer":
      return "integer";
    case "list": {
      const { items } = schema;
      if (Array.isArray(items))
        return `tuple of ${items.map((item) => `\`${typeName(item, definitions)}\``).join(", ")}`;
      return `list of \`${items ? typeName(items, definitions) : "Data"}\``;
    }
    case "map":
      return `map from \`${schema.keys ? typeName(schema.keys, definitions) : "Data"}\` to \`${
        schema.values ? typeName(schema.values, definitions) : "Data"
      }\`, in the order given`;
    default:
      return "any Plutus data";
  }
}

const code = (text: string) => `\`${text}\``;

/* Validators and their types */

type Handler = DocBlueprint["validators"][number] & { handler: string };

function validatorsOf(blueprint: DocBlueprint): Map<string, Handler[]> {
  const byName = new Map<string, Handler[]>();
  for (const entry of blueprint.validators) {
    const parts = entry.title.split(".");
    const [, name, handler] = parts;
    if (parts.length !== 3 || parts.includes("") || !name || !handler)
      throw new Error(`Unexpected validator title "${entry.title}": expected module.validator.handler.`);
    byName.set(name, [...(byName.get(name) ?? []), { ...entry, handler }]);
  }
  return byName;
}

const argument = (value: Handler["datum"], definitions: Definitions) =>
  value === undefined
    ? "—"
    : Object.keys(value.schema).length === 0
      ? "—"
      : code(typeName(value.schema, definitions));

function renderValidator(name: string, handlers: Handler[], definitions: Definitions): string {
  const [first] = handlers;
  if (!first) throw new Error(`The validator "${name}" has no handler.`);
  if (handlers.some((handler) => handler.hash !== first.hash))
    throw new Error(`The handlers of "${name}" do not share one script hash.`);

  const parameters = first.parameters ?? [];
  const lines = [
    `### \`${name}\``,
    "",
    `Script hash in the blueprint, **before** parameters are applied: \`${first.hash}\`.${
      parameters.length > 0 ? " This is not the deployed hash: see the table of what is deployed." : ""
    }`,
    "",
  ];
  if (parameters.length > 0)
    lines.push(
      table(
        ["Parameter", "Type"],
        parameters.map((parameter, index) => [
          code(parameter.title ?? `parameter ${index}`),
          code(typeName(parameter.schema, definitions)),
        ]),
      ),
      "",
    );
  else lines.push("No parameters.", "");
  lines.push(
    table(
      ["Handler", "Datum", "Redeemer"],
      handlers.map((handler) => [
        code(handler.handler),
        argument(handler.datum, definitions),
        argument(handler.redeemer, definitions),
      ]),
    ),
  );
  return lines.join("\n");
}

function renderConstructors(key: string, schema: TypeSchema, definitions: Definitions): string {
  const rows: string[][] = [];
  for (const [position, constructor] of (schema.anyOf ?? []).entries()) {
    const label = `${code(constructor.title ?? `constructor ${position}`)} (${constructor.index ?? position})`;
    const fields = constructor.fields ?? [];
    if (fields.length === 0) rows.push([label, "—", "—", ""]);
    for (const [index, field] of fields.entries())
      rows.push([
        index === 0 ? label : "",
        field.title === undefined ? `(field ${index})` : code(field.title),
        code(typeName(field, definitions)),
        cell(field.description ?? ""),
      ]);
  }
  const lines = [`#### \`${shortName(key)}\``, ""];
  if (schema.description) lines.push(cell(schema.description), "");
  lines.push(table(["Constructor (index)", "Field", "Type", "Note"], rows));
  return lines.join("\n");
}

/**
 * Every validator in the blueprint with its parameters and handlers, then every type the
 * blueprint defines. Field order and constructor index are the on-chain format.
 */
export function renderBlueprint(blueprint: DocBlueprint): string {
  const { definitions, preamble } = blueprint;
  const validators = [...validatorsOf(blueprint)].sort(([a], [b]) => byText(a, b));
  const named = Object.entries(definitions)
    .map(([key, schema]) => ({ key, schema, name: shortName(key) }))
    .sort((a, b) => byText(a.name, b.name) || byText(a.key, b.key));
  const constructors = named.filter((entry) => entry.schema.anyOf !== undefined);
  const plain = named.filter((entry) => entry.schema.anyOf === undefined);

  const sections = [
    `From \`contracts/cardano/plutus.json\`: ${preamble.title} ${preamble.version}, Plutus ${preamble.plutusVersion.toUpperCase()}, compiled by ${preamble.compiler.name} ${preamble.compiler.version}.`,
    ...validators.map(([name, handlers]) => renderValidator(name, handlers, definitions)),
  ];
  if (constructors.length > 0)
    sections.push(
      "### Types",
      "A constructor's index and the order of its fields are the on-chain data format.",
      ...constructors.map((entry) => renderConstructors(entry.key, entry.schema, definitions)),
    );
  if (plain.length > 0)
    sections.push(
      "#### Plain types",
      table(
        ["Type", "On chain"],
        plain.map((entry) => [code(entry.name), plainForm(entry.schema, definitions)]),
      ),
    );
  return sections.join("\n\n");
}

/* What is deployed */

/** The explorer the documents link to. It is the one the scripts and the web app use for Preprod. */
export const EXPLORER = "https://preprod.cardanoscan.io";

/** The text of an asset name when it is printable ASCII: `7265676973747279` → `registry`. */
export function assetText(hex: string): string | null {
  const bytes = hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  if (bytes.length === 0 || bytes.some((byte) => byte < 0x20 || byte > 0x7e)) return null;
  return String.fromCharCode(...bytes);
}

function renderDeploymentTable(deployment: Deployment): string {
  // A link only where a person can follow it: the local devnet has no public explorer.
  const linked = deployment.network === "preprod";
  const tx = (hash: string) => (linked ? `[\`${hash}\`](${EXPLORER}/transaction/${hash})` : code(hash));
  const address = (value: string) => (linked ? `[\`${value}\`](${EXPLORER}/address/${value})` : code(value));
  const outRef = (ref: OutRef) => `${tx(ref.txHash)} #${ref.outputIndex}`;
  const notYet = (name: string) => [code(name), "Not deployed yet", "—", "—", "—"];

  const { alwaysFail, registry, deposit, title } = deployment;
  const rows: string[][] = [
    [code("always_fail"), code(alwaysFail.scriptHash), address(alwaysFail.address), "—", "none"],
    registry
      ? [
          code("registry"),
          code(registry.scriptHash),
          address(registry.address),
          outRef(registry.referenceScript),
          `\`seed\` = ${outRef(registry.seed)}`,
        ]
      : notYet("registry"),
    deposit
      ? [
          code("deposit"),
          code(deposit.scriptHash),
          "— (minting policy only)",
          outRef(deposit.referenceScript),
          `\`registry_policy\` = \`${deposit.params[0]}\``,
        ]
      : notYet("deposit"),
    title
      ? [
          code("title"),
          typeof title.scriptHash === "string" ? code(title.scriptHash) : "see the deployment file",
          typeof title.address === "string" ? address(title.address) : "see the deployment file",
          "see the deployment file",
          "see the deployment file",
        ]
      : notYet("title"),
  ];
  return table(
    [
      "Validator",
      "Script hash (also the policy ID)",
      "Address",
      "Reference script UTxO",
      "Parameters applied",
    ],
    rows,
  );
}

/** The "Deployed" block: one row per validator, then the tokens the policies identify. */
export function renderDeployed(deployment: Deployment, file: string): string {
  const { registry, deposit } = deployment;
  const name = (hex: string) => {
    const text = assetText(hex);
    return text === null ? code(hex) : `\`${hex}\` ("${text}")`;
  };
  const tokens: string[][] = [];
  if (registry)
    tokens.push([
      "Registry auth NFT",
      code(registry.policyId),
      name(registry.assetName),
      deployment.network === "preprod"
        ? `Minted once, in [\`${registry.bootstrapTx}\`](${EXPLORER}/transaction/${registry.bootstrapTx})`
        : `Minted once, in \`${registry.bootstrapTx}\``,
    ]);
  if (deposit)
    tokens.push(["tUSD-D", code(deposit.policyId), name(deposit.assetName), "Test token without value"]);

  const sections = [
    `From \`${file}\`: network \`${deployment.network}\` (network ID ${deployment.networkId}), built with Aiken ${deployment.aiken} at trace level \`${deployment.traceLevel}\`.`,
    renderDeploymentTable(deployment),
  ];
  if (tokens.length > 0) sections.push(table(["Token", "Policy ID", "Asset name", "Note"], tokens));
  return sections.join("\n\n");
}

/* Tests */

export type AikenSource = { path: string; text: string };
export type AikenTest = { name: string; path: string };

/** The tests declared in Aiken sources: a line that starts with `test name(`. */
export function aikenTests(sources: AikenSource[]): AikenTest[] {
  const tests: AikenTest[] = [];
  for (const source of [...sources].sort((a, b) => byText(a.path, b.path)))
    for (const match of source.text.matchAll(/^test\s+([a-z][a-z0-9_]*)\s*\(/gm))
      tests.push({ name: match[1] ?? "", path: source.path });
  return tests;
}

/** The loophole tests DESIGN §5.7 names, in its order: the back-quoted names in that table row. */
export function namedLoopholeTests(design: string): string[] {
  const row = design.split("\n").find((line) => line.startsWith("| Loophole tests (named) |"));
  if (!row) throw new Error("DESIGN §5.7 has no row of named loophole tests.");
  const names = [...row.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((match) => match[1] ?? "");
  if (names.length === 0) throw new Error("DESIGN §5.7 names no loophole test.");
  return names;
}

/**
 * What each named loophole test is there to prove, and the threat in DESIGN §12.1 it answers.
 * Written by hand from §5.4 and §12.1. A name DESIGN adds later appears in the table without a
 * rule until it is added here.
 */
export const LOOPHOLE_RULES: Record<string, { rule: string; threat: string }> = {
  mint_into_wallet_fails: {
    rule: "Mint-time invariant: a title is minted only into the title script",
    threat: "T1",
  },
  mint_to_staked_address_fails: {
    rule: "Mint-time invariant: only the enterprise address, with no staking part",
    threat: "T1, T6",
  },
  transfer_cannot_clear_pledge: { rule: "Invariant 4: only permitted fields change", threat: "T2" },
  cancel_restores_pledge: { rule: "`CancelListing` returns to Pledged with the same pledge", threat: "T3" },
  fake_registry_ignored: { rule: "The registry is found only by its auth NFT", threat: "T4" },
  one_payment_two_titles_fails: { rule: "Invariant 1: one title per transaction", threat: "T5" },
  two_titles_different_stake_parts_fails: {
    rule: "Invariant 1: title inputs are counted by payment credential",
    threat: "T5, T6",
  },
  spend_forged_utxo_fails: {
    rule: "Invariant 1: the input holds exactly one token under the title policy",
    threat: "T6",
  },
  junk_token_in_output_fails: {
    rule: "Invariant 2: the output holds the title token and only ADA",
    threat: "T6",
  },
  redirect_to_other_address_fails: {
    rule: "Invariant 2: the output is at exactly the input's address",
    threat: "T6",
  },
  surrender_while_pledged_fails: { rule: "`Surrender` is allowed from Active only", threat: "T2" },
  buy_after_expiry_fails: { rule: "`Buy`: the validity range ends before `expires_at`", threat: "—" },
  buy_without_upper_bound_fails: { rule: "`Buy`: the validity range has a finite upper bound", threat: "—" },
  underpay_lender_fails: { rule: "`Buy`: the lender's output holds at least `lender_amount`", threat: "—" },
  buy_unpledged_pays_holder_only: {
    rule: "`Buy`: with no pledge, the whole price goes to the holder",
    threat: "—",
  },
  buy_lender_amount_equals_price: {
    rule: "`Buy`: no holder output is needed when the lender takes the whole price",
    threat: "—",
  },
  confirm_release_without_holder_fails: { rule: "`ConfirmRelease`: the holder must sign", threat: "T13" },
  enforce_before_maturity_fails: {
    rule: "`Enforce`: the validity range starts at or after `enforceable_after`",
    threat: "T22",
  },
  enforce_by_holder_fails: { rule: "`Enforce`: only the lender signs", threat: "T22" },
  lender_cancels_listing: { rule: "`CancelListing`: the lender may cancel", threat: "T22" },
  stranger_cancels_before_expiry_fails: {
    rule: "`CancelListing`: before expiry, only the holder or the lender",
    threat: "—",
  },
  anyone_cancels_after_expiry: { rule: "`CancelListing`: anyone, once the listing has expired", threat: "—" },
};

/** The "Tests" block: the named loophole tests with whether each exists, then every test found. */
export function renderTests(tests: AikenTest[], named: string[]): string {
  const found = new Map(tests.map((test) => [test.name, test]));
  const written = named.filter((name) => found.has(name)).length;
  const byPath = new Map<string, AikenTest[]>();
  for (const test of tests) byPath.set(test.path, [...(byPath.get(test.path) ?? []), test]);

  return [
    `**Named loophole tests (DESIGN §5.7):** ${written} of ${named.length} are in the Aiken sources.`,
    table(
      ["Test", "Rule it proves", "Threat (§12.1)", "State"],
      named.map((name) => {
        const test = found.get(name);
        const known = LOOPHOLE_RULES[name];
        return [
          code(name),
          known?.rule ?? "Not described here yet",
          known?.threat ?? "—",
          test ? `Written: \`${test.path}\`` : "Not written yet",
        ];
      }),
    ),
    `**Every test in the Aiken sources:** ${tests.length}. \`aiken check\` runs them all.`,
    table(
      ["File", "Tests", "Names"],
      [...byPath].map(([path, list]) => [
        code(path),
        String(list.length),
        list.map((test) => code(test.name)).join(", "),
      ]),
    ),
  ].join("\n\n");
}

/* The Midnight contract's deployment, when there is one */

/** The "Midnight deployment" block. The file's shape is fixed by the issue that deploys the contract. */
export function renderMidnightDeployment(json: unknown, file: string): string {
  if (json === null) return `Not deployed yet: \`${file}\` does not exist.`;
  const record = z.record(z.string(), z.unknown()).parse(json);
  const rows = Object.entries(record)
    .filter(([, value]) => typeof value === "string" || typeof value === "number")
    .map(([key, value]) => [code(key), code(String(value))]);
  if (rows.length === 0) return `\`${file}\` exists but holds no plain values to show. Read the file.`;
  return [`From \`${file}\`:`, table(["Field", "Value"], rows)].join("\n\n");
}
