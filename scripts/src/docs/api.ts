import { z } from "zod";

import { byText, cell, table } from "./markers.js";

/*
 * Renders an OpenAPI 3 document as Markdown, for docs/API.md (#52). No dependency: the document
 * is read as far as the reference needs it, and anything else in it is left alone.
 *
 * One section per tag; under it each operation with who may call it (its `security`), its
 * parameters, its request body and its responses. A response in `application/problem+json` is an
 * RFC 9457 problem (DESIGN §8.1).
 */

const SchemaSchema = z.looseObject({
  $ref: z.string().optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  format: z.string().optional(),
  items: z.unknown().optional(),
});
type Schema = z.infer<typeof SchemaSchema>;

const MediaSchema = z.record(z.string(), z.looseObject({ schema: z.unknown().optional() }));

const OperationSchema = z.looseObject({
  tags: z.array(z.string()).optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  deprecated: z.boolean().optional(),
  parameters: z
    .array(
      z.looseObject({
        name: z.string(),
        in: z.string(),
        required: z.boolean().optional(),
        description: z.string().optional(),
        schema: z.unknown().optional(),
      }),
    )
    .optional(),
  requestBody: z.looseObject({ content: MediaSchema.optional() }).optional(),
  responses: z
    .record(
      z.string(),
      z.looseObject({ description: z.string().optional(), content: MediaSchema.optional() }),
    )
    .optional(),
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
});
type Operation = z.infer<typeof OperationSchema>;

export const OpenApiSchema = z.looseObject({
  openapi: z.string(),
  info: z.looseObject({ title: z.string(), version: z.string(), description: z.string().optional() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  tags: z.array(z.looseObject({ name: z.string(), description: z.string().optional() })).optional(),
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
});
export type OpenApi = z.infer<typeof OpenApiSchema>;

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const UNTAGGED = "Other";

/** How a schema is named in the reference: a component's name, or its plain type. */
export function schemaName(value: unknown): string {
  const parsed = SchemaSchema.safeParse(value);
  if (!parsed.success) return "—";
  const schema: Schema = parsed.data;
  if (schema.$ref !== undefined) return `\`${schema.$ref.split("/").at(-1) ?? schema.$ref}\``;
  const type = Array.isArray(schema.type) ? schema.type.join(" or ") : schema.type;
  if (type === "array") return `array of ${schemaName(schema.items)}`;
  if (type === undefined) return "—";
  return schema.format === undefined ? type : `${type} (${schema.format})`;
}

function body(content: Record<string, { schema?: unknown }> | undefined): string {
  const entries = Object.entries(content ?? {});
  if (entries.length === 0) return "—";
  return entries.map(([media, value]) => `${schemaName(value.schema)} (\`${media}\`)`).join(", ");
}

/** Who may call an operation, from its own `security` or the document's. */
function callers(operation: Operation, document: OpenApi): string {
  const security = operation.security ?? document.security;
  if (security === undefined) return "Not stated in the OpenAPI document";
  // No requirement at all, or only empty ones.
  if (security.every((entry) => Object.keys(entry).length === 0)) return "Anyone: no authentication";
  return security
    .map((entry) =>
      Object.entries(entry)
        .map(([scheme, scopes]) =>
          scopes.length > 0
            ? `\`${scheme}\` with ${scopes.map((scope) => `\`${scope}\``).join(", ")}`
            : `\`${scheme}\``,
        )
        .join(" and "),
    )
    .join("; or ");
}

function renderOperation(method: string, path: string, operation: Operation, document: OpenApi): string {
  const lines = [`#### \`${method.toUpperCase()} ${path}\``, ""];
  if (operation.deprecated) lines.push("**Deprecated.**", "");
  if (operation.summary) lines.push(operation.summary.trim(), "");
  if (operation.description) lines.push(operation.description.trim(), "");
  lines.push(`- **Who may call:** ${callers(operation, document)}`);
  lines.push(`- **Request body:** ${body(operation.requestBody?.content)}`);

  const parameters = operation.parameters ?? [];
  if (parameters.length > 0)
    lines.push(
      "",
      table(
        ["Parameter", "In", "Required", "Type", "Note"],
        parameters.map((parameter) => [
          `\`${parameter.name}\``,
          parameter.in,
          parameter.required ? "yes" : "no",
          schemaName(parameter.schema),
          cell(parameter.description ?? ""),
        ]),
      ),
    );

  const responses = Object.entries(operation.responses ?? {}).sort(([a], [b]) => byText(a, b));
  if (responses.length > 0)
    lines.push(
      "",
      table(
        ["Status", "Meaning", "Body"],
        responses.map(([status, response]) => [
          status,
          cell(response.description ?? ""),
          body(response.content),
        ]),
      ),
    );
  return lines.join("\n");
}

/** The whole reference for one OpenAPI document. `file` is where it was read from. */
export function renderApi(json: unknown, file: string): string {
  const document = OpenApiSchema.parse(json);
  const byTag = new Map<string, string[]>();
  let count = 0;
  for (const path of Object.keys(document.paths).sort(byText))
    for (const method of METHODS) {
      const raw = document.paths[path]?.[method];
      if (raw === undefined) continue;
      const operation = OperationSchema.parse(raw);
      const tag = operation.tags?.[0] ?? UNTAGGED;
      byTag.set(tag, [...(byTag.get(tag) ?? []), renderOperation(method, path, operation, document)]);
      count += 1;
    }

  // Tags in the order the document declares them, then any others by name, then the untagged.
  const declared = (document.tags ?? []).map((tag) => tag.name);
  const order = [
    ...declared.filter((name) => byTag.has(name)),
    ...[...byTag.keys()].filter((name) => !declared.includes(name) && name !== UNTAGGED).sort(byText),
    ...(byTag.has(UNTAGGED) && !declared.includes(UNTAGGED) ? [UNTAGGED] : []),
  ];

  const sections = [
    `From \`${file}\`: ${document.info.title} ${document.info.version}, OpenAPI ${document.openapi}. ${count} ${count === 1 ? "operation" : "operations"}.`,
  ];
  for (const name of order) {
    sections.push(`### ${name}`);
    const description = document.tags?.find((tag) => tag.name === name)?.description;
    if (description) sections.push(description.trim());
    sections.push(...(byTag.get(name) ?? []));
  }
  return sections.join("\n\n");
}

/** What a block says while there is no OpenAPI document to render. */
export function notExported(file: string): string {
  return `Not exported yet: \`${file}\` does not exist. When it does, \`pnpm docs:gen\` renders it here.`;
}

/** The problem types a client may meet, as `packages/shared` defines them. */
export function renderProblemTypes(types: string[]): string {
  if (types.length === 0) throw new Error("No problem type is defined.");
  return [
    `From \`PROBLEM_TYPES\` in \`packages/shared\`: ${types.length} types. A released type is never renamed.`,
    table(
      ["Type"],
      [...types].sort(byText).map((type) => [`\`${type}\``]),
    ),
  ].join("\n\n");
}
