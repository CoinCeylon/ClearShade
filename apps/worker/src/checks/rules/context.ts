import {
  CheckExtraction,
  Hex32,
  type DocumentType,
  type GroundedDocument,
  type GroundedExtractionField,
} from "@clearshade/shared";
import { z } from "zod";

import { readField } from "../field-read.js";
import { parseIsoDate } from "../normalise.js";
import type { SanctionsList } from "../sanctions/match.js";
import type { FieldRead, RuleContext, TitleFacts } from "./types.js";

export const TitleFactsSchema = z.strictObject({
  vessel: z.string(),
  voyage: z.string(),
  docSalt: Hex32,
  docCommitment: Hex32,
});

type AnyFields = Readonly<Record<string, GroundedExtractionField | GroundedExtractionField[] | undefined>>;

/**
 * Builds the context the rules read. The extraction and the title's data are validated here, so a rule
 * never sees a shape it does not expect. Throws on input that is not valid: that is a fault of the
 * caller, not of a document.
 */
export function createRuleContext(input: {
  extraction: CheckExtraction;
  presentationDate: string;
  title: TitleFacts;
  sanctions: SanctionsList | null;
}): RuleContext {
  const extraction = CheckExtraction.parse(input.extraction);
  const title = TitleFactsSchema.parse(input.title);
  if (parseIsoDate(input.presentationDate) === undefined || input.presentationDate.length !== 10)
    throw new RangeError("presentationDate must be a UTC calendar date, YYYY-MM-DD");

  const byType = new Map<DocumentType, GroundedDocument>(extraction.documents.map((d) => [d.type, d]));

  const read = (type: DocumentType, name: string): FieldRead => {
    const document = byType.get(type);
    if (!document) return { state: "ungrounded" };
    const fields = document.fields as AnyFields | null;
    const field = fields !== null && Object.hasOwn(fields, name) ? fields[name] : undefined;
    return readField(document.status, Array.isArray(field) ? undefined : field);
  };

  return {
    read,
    get: (type: DocumentType, name: string) => {
      const field = read(type, name);
      return field.state === "grounded" ? field.value : undefined;
    },
    list: (type: DocumentType, name: string) => {
      const document = byType.get(type);
      if (!document || document.status !== "extracted" || document.fields === null) return undefined;
      const fields = document.fields as AnyFields;
      const entries = Object.hasOwn(fields, name) ? fields[name] : undefined;
      if (!Array.isArray(entries)) return undefined;
      // An entry with nothing in it states nothing a rule could clear: it is not "absent", it is unusable.
      return entries.map((entry): FieldRead => {
        const field = readField(document.status, entry);
        return field.state === "grounded" ? field : { state: "ungrounded" };
      });
    },
    document: (type) => {
      const document = byType.get(type);
      return document ? { sha256: document.sha256, status: document.status } : undefined;
    },
    presentationDate: input.presentationDate,
    title,
    // Anything that is not a list is no list: R12 then reports that nothing was screened.
    sanctions: input.sanctions ?? null,
  };
}
