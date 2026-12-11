import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { EXTRACTION_FIELDS, EXTRACTION_LIST_FIELDS, EXTRACTION_SCHEMAS } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { DOCUMENT_TYPES, kindOf, parseModelExtraction, schemaFor } from "../../src/checks/schemas.js";
import { answer } from "./extraction-fixtures.js";

describe("the schema asked of the model", () => {
  it("is the one the rules engine reads: one per document type, from @clearshade/shared", () => {
    expect([...DOCUMENT_TYPES].sort()).toEqual(Object.keys(EXTRACTION_SCHEMAS).sort());
    for (const docType of DOCUMENT_TYPES) expect(schemaFor(docType)).toBe(EXTRACTION_SCHEMAS[docType]);
  });

  it("has the fields issue #41 lists", () => {
    expect(EXTRACTION_FIELDS.invoice).toEqual([
      "invoiceNumber",
      "issueDate",
      "seller",
      "buyer",
      "currency",
      "totalAmount",
      "goodsDescription",
      "quantity",
      "quantityUnit",
      "lcNumber",
      "blNumber",
    ]);
    expect(EXTRACTION_FIELDS.packing_list).toEqual([
      "number",
      "date",
      "goodsDescription",
      "quantity",
      "quantityUnit",
      "packages",
      "grossWeightKg",
      "netWeightKg",
      "blNumber",
    ]);
    expect([...EXTRACTION_FIELDS.bill_of_lading, ...EXTRACTION_LIST_FIELDS.bill_of_lading]).toEqual([
      "blNumber",
      "carrierName",
      "shipper",
      "consignee",
      "notifyParty",
      "vessel",
      "voyage",
      "portOfLoading",
      "portOfDischarge",
      "shippedOnBoardDate",
      "goodsDescription",
      "packages",
      "grossWeightKg",
      "containerNumbers",
      "clauses",
    ]);
    expect(EXTRACTION_FIELDS.lc_terms).toEqual([
      "lcNumber",
      "applicant",
      "beneficiary",
      "currency",
      "amount",
      "amountTolerancePercent",
      "aboutWording",
      "latestShipmentDate",
      "expiryDate",
      "presentationPeriodDays",
      "portOfLoading",
      "portOfDischarge",
      "goodsDescription",
      "consignee",
      "notifyParty",
    ]);
  });

  /*
   * What the installed SDK's own helper sends for these schemas. Structured outputs take a small part of
   * JSON Schema; the helper moves what it knows to be unsupported (the bounds of an integer) into a
   * description. This holds the result to plain objects, strings, integers, arrays and null, with every
   * property required and one shared definition for a field. Whether the API accepts exactly this form
   * is not something a test without the API can show.
   */
  it.each(DOCUMENT_TYPES)("%s: becomes a plain JSON schema through the SDK's helper", (docType) => {
    const { type, schema } = zodOutputFormat(schemaFor(docType));
    expect(type).toBe("json_schema");
    const KEYS = new Set([
      "$defs",
      "$ref",
      "type",
      "properties",
      "required",
      "additionalProperties",
      "items",
      "anyOf",
      "description",
    ]);
    const TYPES = new Set(["object", "string", "integer", "array", "null"]);
    let objects = 0;
    const refs = new Set<string>();
    const walk = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) throw new Error(`${path}: not a schema`);
      const schemaNode = node as Record<string, unknown>;
      for (const key of Object.keys(schemaNode)) expect(KEYS.has(key), `${path}.${key}`).toBe(true);
      for (const name of [schemaNode["type"] ?? []].flat())
        expect(TYPES.has(name as string), `${path}: ${JSON.stringify(name)}`).toBe(true);
      if (typeof schemaNode["$ref"] === "string") refs.add(schemaNode["$ref"]);
      if (schemaNode["type"] === "object") {
        objects += 1;
        const properties = schemaNode["properties"] as Record<string, unknown>;
        expect(schemaNode["additionalProperties"], path).toBe(false);
        expect([...(schemaNode["required"] as string[])].sort(), path).toEqual(
          Object.keys(properties).sort(),
        );
        for (const [name, child] of Object.entries(properties)) walk(child, `${path}.${name}`);
      }
      if (schemaNode["type"] === "array") walk(schemaNode["items"], `${path}[]`);
      for (const [index, variant] of ((schemaNode["anyOf"] as unknown[] | undefined) ?? []).entries())
        walk(variant, `${path}|${index}`);
      for (const [name, definition] of Object.entries((schemaNode["$defs"] as object | undefined) ?? {}))
        walk(definition, `${path}#${name}`);
    };
    walk(schema, docType);
    // The document, the one definition every field refers to, and the entry of the reported instructions.
    expect(objects).toBe(3);
    expect([...refs]).toEqual(["#/$defs/__schema0"]);
    expect(Object.keys((schema as { $defs: object }).$defs)).toEqual(["__schema0"]);
    expect((schema as { $defs: Record<string, unknown> }).$defs["__schema0"]).toEqual({
      type: "object",
      properties: {
        value: { type: ["string", "null"] },
        quote: { type: ["string", "null"] },
        page: {
          anyOf: [
            { type: "integer", description: "{minimum: -9007199254740991, maximum: 9007199254740991}" },
            { type: "null" },
          ],
        },
      },
      additionalProperties: false,
      required: ["value", "quote", "page"],
    });
    const properties = (schema as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(properties)).toEqual([
      ...EXTRACTION_FIELDS[docType],
      ...EXTRACTION_LIST_FIELDS[docType],
      "suspectedInstructions",
    ]);
    const text = JSON.stringify(schema);
    for (const keyword of [
      "pattern",
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
      "format",
      "enum",
      "oneOf",
      "allOf",
      "minimum",
      "maximum",
      "const",
      "default",
    ])
      expect(text, keyword).not.toContain(`"${keyword}":`);
  });
});

describe("the kind of each field", () => {
  it("is text unless the field is an amount, a whole number or a date", () => {
    const kinds = Object.fromEntries(
      DOCUMENT_TYPES.map((docType) => [
        docType,
        Object.fromEntries(
          [...EXTRACTION_FIELDS[docType], ...EXTRACTION_LIST_FIELDS[docType]]
            .map((name) => [name, kindOf(docType, name)] as const)
            .filter(([, kind]) => kind !== "text"),
        ),
      ]),
    );
    expect(kinds).toEqual({
      invoice: { issueDate: "date", totalAmount: "amount", quantity: "amount" },
      packing_list: {
        date: "date",
        quantity: "amount",
        packages: "integer",
        grossWeightKg: "amount",
        netWeightKg: "amount",
      },
      bill_of_lading: { shippedOnBoardDate: "date", packages: "integer", grossWeightKg: "amount" },
      lc_terms: {
        amount: "amount",
        amountTolerancePercent: "amount",
        latestShipmentDate: "date",
        expiryDate: "date",
        presentationPeriodDays: "integer",
      },
    });
    expect(kindOf("invoice", "seller")).toBe("text");
    expect(kindOf("bill_of_lading", "clauses")).toBe("text");
  });

  it("refuses a name the document type does not have", () => {
    for (const name of ["amount", "constructor", "__proto__", "toString", "suspectedInstructions", ""])
      expect(() => kindOf("invoice", name), name).toThrow("invoice has no field");
    expect(() => kindOf("lc_terms", "totalAmount")).toThrow();
  });
});

describe("a model's answer", () => {
  it("every hand-written answer fits the schema of its document type", () => {
    for (const name of ["invoice", "packing-list", "bill-of-lading", "lc-terms"]) {
      const { docType, output } = answer(name);
      expect(parseModelExtraction(docType, output), name).toEqual(output);
    }
  });

  it("is refused if it does not fit, and never changed to fit", () => {
    const invoice = answer("invoice").output;
    expect(parseModelExtraction("packing_list", invoice)).toBeUndefined();
    expect(parseModelExtraction("invoice", { ...invoice, seller: null })).toBeUndefined();
    expect(
      parseModelExtraction("invoice", { ...invoice, seller: { value: 1, quote: null, page: null } }),
    ).toBeUndefined();
    expect(parseModelExtraction("invoice", undefined)).toBeUndefined();
    expect(parseModelExtraction("invoice", [invoice])).toBeUndefined();
  });
});
