import { describe, expect, it } from "vitest";

import {
  CheckReport,
  ContainerNumber,
  FinancingRequestCreate,
  FinancingRequestShared,
  ListingTerms,
  ModeATerms,
  PROBLEM_TYPES,
  ProblemDetails,
  TitleIssueRequest,
} from "../src/index.js";

const h32 = "ab".repeat(32);
const kh = "cd".repeat(28);
const uuid = "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c";

const title = {
  blNumber: "DEMO 000123",
  vessel: { name: "MV Ceylon Star", imo: "9321483" },
  voyage: "042E",
  portOfLoading: "LKCMB",
  portOfDischarge: "DEHAM",
  shipper: { name: "Lanka Tea Exports Ltd", address: "Colombo 03" },
  consignee: { name: "Hamburg Imports GmbH" },
  containers: ["CSQU3054383"],
  shippedOnBoardDate: "2026-12-01",
  holderOrganisationId: uuid,
};

describe("primitives", () => {
  it("container_number_check_digit", () => {
    expect(ContainerNumber.safeParse("CSQU3054383").success).toBe(true);
    expect(ContainerNumber.safeParse("CSQU3054384").success).toBe(false);
    expect(ContainerNumber.safeParse("csqu3054383").success).toBe(false);
  });
});

describe("TitleIssueRequest", () => {
  it("accepts a valid request", () => {
    expect(TitleIssueRequest.safeParse(title).success).toBe(true);
  });

  it("rejects unknown keys, bad ports, bad bills and empty containers", () => {
    expect(TitleIssueRequest.safeParse({ ...title, extra: 1 }).success).toBe(false);
    expect(TitleIssueRequest.safeParse({ ...title, vessel: { name: "X", flag: "LK" } }).success).toBe(false);
    expect(TitleIssueRequest.safeParse({ ...title, portOfLoading: "Colombo" }).success).toBe(false);
    expect(TitleIssueRequest.safeParse({ ...title, blNumber: "ABC#1" }).success).toBe(false);
    expect(TitleIssueRequest.safeParse({ ...title, containers: [] }).success).toBe(false);
    expect(TitleIssueRequest.safeParse({ ...title, shippedOnBoardDate: "01/12/2026" }).success).toBe(false);
  });
});

describe("ListingTerms", () => {
  const swap = { mode: "atomic_swap", buyer: kh, expiresAt: 1, price: 100, lenderAmount: 60 };
  const confirmed = { mode: "bank_confirmed", buyer: kh, expiresAt: 1, buyerBank: kh, termsHash: h32 };

  it("accepts both modes", () => {
    expect(ListingTerms.safeParse(swap).success).toBe(true);
    expect(ListingTerms.safeParse(confirmed).success).toBe(true);
  });

  it("listing_lender_amount_not_above_price", () => {
    expect(ListingTerms.safeParse({ ...swap, lenderAmount: 100 }).success).toBe(true);
    expect(ListingTerms.safeParse({ ...swap, lenderAmount: 101 }).success).toBe(false);
    expect(ListingTerms.safeParse({ ...swap, price: 0, lenderAmount: 0 }).success).toBe(false);
  });

  it("rejects unknown keys and mixed-mode fields", () => {
    expect(ListingTerms.safeParse({ ...swap, termsHash: h32 }).success).toBe(false);
    expect(ListingTerms.safeParse({ ...confirmed, price: 1 }).success).toBe(false);
    expect(ListingTerms.safeParse({ ...swap, mode: "other" }).success).toBe(false);
  });
});

describe("ModeATerms", () => {
  const terms = { price: 100, lender_amount: 40, currency: "USD", remittance_account: "ACC-1" };
  it("accepts exactly the four snake_case keys", () => {
    expect(ModeATerms.safeParse(terms).success).toBe(true);
    expect(ModeATerms.safeParse({ ...terms, lenderAmount: 1 }).success).toBe(false);
    expect(ModeATerms.safeParse({ ...terms, currency: "usd" }).success).toBe(false);
    expect(ModeATerms.safeParse({ ...terms, lender_amount: 101 }).success).toBe(false);
    expect(ModeATerms.safeParse({ ...terms, price: 1.5 }).success).toBe(false);
  });
});

describe("financing requests", () => {
  const create = {
    instrument: "title",
    titleId: h32,
    bankOrganisationId: uuid,
    checkId: uuid,
    consent: true,
  };

  it("accepts a valid create body", () => {
    expect(FinancingRequestCreate.safeParse(create).success).toBe(true);
  });

  it("financing_request_rejects_amount_fields", () => {
    for (const field of ["amount", "tenor", "rate", "loanAmount"]) {
      expect(FinancingRequestCreate.safeParse({ ...create, [field]: 1 }).success).toBe(false);
    }
    expect(FinancingRequestCreate.safeParse({ ...create, consent: false }).success).toBe(false);
  });

  it("validates the shared request", () => {
    const shared = {
      id: uuid,
      titleId: h32,
      checkId: uuid,
      reportHash: h32,
      blNumber: "DEMO 000123",
      blSalt: h32,
      holderKeyHash: kh,
      createdAt: "2026-12-09T10:00:00Z",
    };
    expect(FinancingRequestShared.safeParse(shared).success).toBe(true);
    expect(FinancingRequestShared.safeParse({ ...shared, amount: 5 }).success).toBe(false);
    expect(FinancingRequestShared.safeParse({ ...shared, blSalt: "AB".repeat(32) }).success).toBe(false);
  });
});

describe("CheckReport", () => {
  const report = {
    schema: "clearshade.check/v1",
    titleId: h32,
    documents: [
      {
        type: "invoice",
        sha256: h32,
        fields: { amount: { value: "48500.00", quote: "TOTAL USD 48,500.00", page: 1, grounded: true } },
      },
    ],
    rules: [{ id: "R06", result: "pass", detail: "Presented 9 days after shipment" }],
    sanctions: { result: "clear", listsVersion: "2026-12-01" },
    outcome: "pass",
    model: "claude-opus-5-5",
    rulesetVersion: "2026.12",
    createdAt: "2026-12-09T10:00:00Z",
  };

  it("accepts the DESIGN §10.4 example", () => {
    expect(CheckReport.safeParse(report).success).toBe(true);
  });

  it("rejects unknown keys, bad rule IDs and wrong schema tags", () => {
    expect(CheckReport.safeParse({ ...report, extra: true }).success).toBe(false);
    expect(CheckReport.safeParse({ ...report, schema: "clearshade.check/v2" }).success).toBe(false);
    expect(
      CheckReport.safeParse({ ...report, rules: [{ id: "R6", result: "pass", detail: "" }] }).success,
    ).toBe(false);
    expect(CheckReport.safeParse({ ...report, outcome: "ok" }).success).toBe(false);
  });
});

describe("ProblemDetails", () => {
  it("uses stable URNs", () => {
    expect(PROBLEM_TYPES["validation-error"]).toBe("urn:clearshade:problem:validation-error");
    expect(Object.keys(PROBLEM_TYPES)).toHaveLength(16);
    expect(Object.isFrozen(PROBLEM_TYPES)).toBe(true);
  });

  it("validates problem bodies", () => {
    const p = {
      type: PROBLEM_TYPES["not-found"],
      title: "Not found",
      status: 404,
      requestId: "req_1",
      errors: [{ path: "/titleId", message: "unknown" }],
    };
    expect(ProblemDetails.safeParse(p).success).toBe(true);
    expect(ProblemDetails.safeParse({ ...p, status: 200 }).success).toBe(false);
    expect(ProblemDetails.safeParse({ ...p, stack: "x" }).success).toBe(false);
  });
});
