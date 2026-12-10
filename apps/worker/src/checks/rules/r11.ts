import { bytesEqual, docCommitment, fromHex } from "@clearshade/shared";

import { show, textKey, vesselKey } from "../normalise.js";
import {
  conclude,
  fail,
  field,
  pass,
  readAll,
  review,
  unreadable,
  type FieldRef,
  type Part,
} from "./support.js";
import type { Rule, RuleContext } from "./types.js";

/** A field of the bill against the carrier's own record of it. */
function matchesTitle(
  ctx: RuleContext,
  ref: FieldRef,
  issued: string,
  key: (text: string) => string | undefined,
  what: string,
): Part {
  const read = readAll(ctx, [ref]);
  if (!read.ok) return read.part;
  const onBill = key(read.fields[0].value);
  if (onBill === undefined) return unreadable(ref, `a ${what}`);
  const onTitle = key(issued);
  if (onTitle === undefined) return review(`Not decided: the carrier's issue data has no ${what}`);
  return onBill === onTitle
    ? pass()
    : fail(`the ${what} ${show(read.fields[0].value)} is not the carrier's ${show(issued)}`);
}

/**
 * blake2b_256(doc_salt ‖ sha256(uploaded B/L)) against the title's on-chain `doc_commitment`. The file's
 * hash was computed by the platform at upload, so this part does not depend on what the model read.
 * Neither the salt nor the commitment is put in the detail.
 */
function isIssuedDocument(ctx: RuleContext): Part {
  const uploaded = ctx.document("bill_of_lading");
  if (uploaded === undefined) return review("Not decided: no bill of lading was uploaded");
  const commitment = docCommitment(fromHex(ctx.title.docSalt), fromHex(uploaded.sha256));
  return bytesEqual(commitment, fromHex(ctx.title.docCommitment))
    ? pass()
    : fail("the uploaded file does not match the title's on-chain document commitment");
}

/**
 * R11: the bill's vessel and voyage equal the carrier's issue data for this title, and the uploaded B/L
 * is the very file the carrier committed to on-chain.
 */
export const r11: Rule = (ctx) =>
  conclude(
    "R11",
    [
      matchesTitle(ctx, field("bill_of_lading", "vessel"), ctx.title.vessel, vesselKey, "vessel"),
      matchesTitle(ctx, field("bill_of_lading", "voyage"), ctx.title.voyage, textKey, "voyage"),
      isIssuedDocument(ctx),
    ],
    "Vessel and voyage match the carrier-issued title, and the uploaded B/L is the carrier-issued document",
    "Uploaded B/L is not the carrier-issued document: ",
  );
