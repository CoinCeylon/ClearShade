import { docCommitmentFromPdf, fromHex, hex, sha256, utf8 } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { r11 } from "../../../src/checks/rules/r11.js";
import {
  BL_PDF,
  consistent,
  DOC_SALT,
  g,
  refused,
  run,
  TITLE,
  withField,
  withSha256,
  withStatus,
  without,
} from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

const PREFIX = "Uploaded B/L is not the carrier-issued document: ";

describe("R11: the uploaded B/L is the carrier-issued document", () => {
  it("passes when vessel and voyage match the issue data and the file matches the on-chain commitment", () => {
    // The bill prints "MV Demo Voyager"; the carrier recorded "Demo Voyager".
    expect(run(r11, consistent())).toEqual({
      id: "R11",
      result: "pass",
      detail:
        "Vessel and voyage match the carrier-issued title, and the uploaded B/L is the carrier-issued document",
    });
  });

  it("fails a different PDF: its hash does not open the commitment", () => {
    const other = hex(sha256(utf8("%PDF-1.7 the same bill with one figure changed")));
    expect(run(r11, withSha256(consistent(), "bill_of_lading", other))).toEqual({
      id: "R11",
      result: "fail",
      detail: `${PREFIX}the uploaded file does not match the title's on-chain document commitment`,
    });
  });

  it("fails a wrong document salt", () => {
    const result = run(r11, consistent(), { title: { ...TITLE, docSalt: "03".repeat(32) } });
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("does not match the title's on-chain document commitment");
  });

  it("fails when the title's commitment is for another document", () => {
    const docCommitment = hex(
      docCommitmentFromPdf(fromHex(DOC_SALT), utf8("%PDF-1.7 another carrier-issued bill")),
    );
    expect(run(r11, consistent(), { title: { ...TITLE, docCommitment } }).result).toBe("fail");
  });

  it("never puts the salt, the commitment or the file hash in the detail", () => {
    const failed = run(r11, consistent(), { title: { ...TITLE, docSalt: "03".repeat(32) } });
    for (const secret of [TITLE.docSalt, "03".repeat(32), TITLE.docCommitment, hex(sha256(BL_PDF))])
      expect(failed.detail).not.toContain(secret);
  });

  it("fails a different vessel, with both names", () => {
    expect(run(r11, withField(consistent(), "bill_of_lading", "vessel", g("MV Other Star")))).toEqual({
      id: "R11",
      result: "fail",
      detail: `${PREFIX}the vessel "MV Other Star" is not the carrier's "Demo Voyager"`,
    });
  });

  it("fails a different voyage", () => {
    const result = run(r11, withField(consistent(), "bill_of_lading", "voyage", g("049E")));
    expect(result.result).toBe("fail");
    expect(result.detail).toBe(`${PREFIX}the voyage "049E" is not the carrier's "048W"`);
  });

  it.each(["Demo Voyager", "M/V DEMO VOYAGER", "m.v. Demo Voyager", "MT Demo Voyager", "DEMO-VOYAGER"])(
    "reads the vessel %j as the carrier's Demo Voyager",
    (vessel) => {
      expect(run(r11, withField(consistent(), "bill_of_lading", "vessel", g(vessel))).result).toBe("pass");
    },
  );

  it("reads the voyage without case or punctuation", () => {
    expect(run(r11, withField(consistent(), "bill_of_lading", "voyage", g("048-w"))).result).toBe("pass");
  });

  it("still checks the file of a scanned bill: the hash does not come from the model", () => {
    const scanned = withStatus(consistent(), "bill_of_lading", "needs_human_confirmation");
    expect(run(r11, scanned).result).toBe("needs_review");
    const otherFile = withSha256(scanned, "bill_of_lading", "00".repeat(32));
    expect(run(r11, otherFile).result).toBe("fail");
    expect(
      run(r11, withSha256(refused(consistent(), "bill_of_lading"), "bill_of_lading", "00".repeat(32))).result,
    ).toBe("fail");
  });

  it("needs review when no bill of lading was uploaded", () => {
    const result = run(r11, without(consistent(), "bill_of_lading"));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("no bill of lading was uploaded");
  });

  it("needs review when the carrier's issue data has no vessel or voyage to compare", () => {
    const result = run(r11, consistent(), { title: { ...TITLE, vessel: "", voyage: "-" } });
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("the carrier's issue data has no vessel");
    expect(result.detail).toContain("the carrier's issue data has no voyage");
  });

  itNeedsEachField(r11, [
    ["bill_of_lading", "vessel"],
    ["bill_of_lading", "voyage"],
  ]);
});
