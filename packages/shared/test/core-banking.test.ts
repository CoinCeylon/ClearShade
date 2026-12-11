import { describe, expect, it } from "vitest";

import {
  amountToMinor,
  CoreBooking,
  CoreDisbursementRequest,
  CoreLedger,
  CoreRepaymentRequest,
} from "../src/core-banking.js";

// Made-up loans and references: a bank's own records, which never reach the platform.
const LOAN = "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const disbursement = {
  loanId: LOAN,
  amountMinor: 3_500_000,
  currency: "USD",
  clientRef: "CLIENT-DEMO-TEA-0042",
  valueDate: "2026-12-11",
};
const repayment = { loanId: LOAN, amountMinor: 3_500_000, currency: "USD", source: "tusd-d" };

describe("the notices a bank node sends its core banking system", () => {
  it("a disbursement names the loan, the amount in minor units, the currency, the client and the day", () => {
    expect(CoreDisbursementRequest.parse(disbursement)).toEqual(disbursement);
    for (const changed of [
      { ...disbursement, amountMinor: 0 },
      { ...disbursement, amountMinor: 1.5 },
      { ...disbursement, amountMinor: "3500000" },
      { ...disbursement, currency: "usd" },
      { ...disbursement, loanId: "loan-1" },
      { ...disbursement, valueDate: "2026-12-11T10:00:00Z" },
      { ...disbursement, clientRef: "" },
      { ...disbursement, titleId: "ab".repeat(32) },
      Object.fromEntries(Object.entries(disbursement).filter(([name]) => name !== "clientRef")),
    ])
      expect(CoreDisbursementRequest.safeParse(changed).success, JSON.stringify(changed)).toBe(false);
  });

  it("a repayment names where the money came from, and no client", () => {
    expect(CoreRepaymentRequest.parse(repayment)).toEqual(repayment);
    expect(CoreRepaymentRequest.safeParse({ ...repayment, source: "mode-a" }).success).toBe(true);
    for (const changed of [
      { ...repayment, source: "cash" },
      { ...repayment, clientRef: "CLIENT-DEMO-TEA-0042" },
      { ...repayment, amountMinor: -1 },
    ])
      expect(CoreRepaymentRequest.safeParse(changed).success).toBe(false);
  });

  it("the core system answers with its own reference, and lists what it booked", () => {
    expect(CoreBooking.safeParse({ coreRef: "DISB-BANKA-000001", status: "booked" }).success).toBe(true);
    expect(CoreBooking.safeParse({ coreRef: "REPAY-BANKA-000001", status: "booked" }).success).toBe(true);
    expect(CoreBooking.safeParse({ coreRef: "LOAN-1", status: "booked" }).success).toBe(false);
    expect(CoreBooking.safeParse({ coreRef: "DISB-BANKA-000001", status: "pending" }).success).toBe(false);
    const ledger = {
      bank: "bank-a",
      entries: [
        {
          type: "disbursement",
          coreRef: "DISB-BANKA-000001",
          ...disbursement,
          bookedAt: "2026-12-11T10:00:00.000Z",
        },
        {
          type: "repayment",
          coreRef: "REPAY-BANKA-000001",
          ...repayment,
          bookedAt: "2026-12-12T10:00:00.000Z",
        },
      ],
    };
    expect(CoreLedger.parse(ledger)).toEqual(ledger);
  });

  it("turns the bank node's decimal amount into minor units, exactly, or refuses it", () => {
    expect(amountToMinor("35000.00")).toBe(3_500_000);
    expect(amountToMinor("0.01")).toBe(1);
    expect(amountToMinor("12345678.90")).toBe(1_234_567_890);
    // No rounding through a float: 0.1 + 0.2 is not asked of anyone.
    expect(amountToMinor("0.30")).toBe(30);
    expect(amountToMinor("1005.15")).toBe(100_515);
    for (const amount of [
      "35000",
      "35000.0",
      "35000.000",
      "35,000.00",
      "-1.00",
      "0.00",
      "1e3",
      "",
      " 1.00",
      "01.00",
    ])
      expect(() => amountToMinor(amount), amount).toThrow(RangeError);
  });
});
