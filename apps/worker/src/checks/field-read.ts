/**
 * The one place that decides whether a rule may use an extracted value (issue #42, DESIGN §10.1 step 3).
 * The report's `grounded` flag comes from the same function, so the signed report says exactly what the
 * rules were allowed to read.
 */
import type { DocumentReadStatus, GroundedExtractionField } from "@clearshade/shared";

import { isWellFormed, MAX_FIELD_TEXT } from "./normalise.js";
import type { FieldRead } from "./rules/types.js";

/**
 * A field is usable only if all of these hold: the document was read (`extracted`), the grounding step
 * marked the field grounded, the value, quote and page are present, the page is a real page number, and
 * both strings are well-formed Unicode of at most `MAX_FIELD_TEXT` characters. Anything else is `ungrounded`, except a field with no value and
 * no quote in a document that was read, which the document does not state (`absent`).
 */
export function readField(status: DocumentReadStatus, field: GroundedExtractionField | undefined): FieldRead {
  if (status !== "extracted" || field === undefined) return { state: "ungrounded" };
  const { value, quote, page, grounded } = field;
  if (!grounded) return value === null && quote === null ? { state: "absent" } : { state: "ungrounded" };
  if (value === null || quote === null || page === null) return { state: "ungrounded" };
  if (!Number.isSafeInteger(page) || page < 1) return { state: "ungrounded" };
  if (value.length > MAX_FIELD_TEXT || quote.length > MAX_FIELD_TEXT) return { state: "ungrounded" };
  if (!isWellFormed(value) || !isWellFormed(quote)) return { state: "ungrounded" };
  return { state: "grounded", value, quote, page };
}
