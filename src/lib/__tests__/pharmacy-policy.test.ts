import { describe, expect, it } from "vitest";
import {
  DEFAULT_PHARMACY_POLICY,
  pharmacyGateFrom,
  pharmacyGateOf,
  pharmacyPolicyOf,
  rxLevelsOf,
} from "../business-type";

describe("pharmacy policy (Phase 2 keys)", () => {
  it("defaults: cashier cap 10%, no company caps, record / record / require, signature on", () => {
    expect(DEFAULT_PHARMACY_POLICY).toEqual({
      defaultDiscountBp: 0,
      receiptShowBatch: true,
      cashierMaxDiscountBp: 1000,
      companyMaxDiscountBp: {},
      rx: { antibiotic: "record", psychotropic: "record", narcotic: "require" },
      receiptSignatureLine: true,
    });
    expect(pharmacyPolicyOf({})).toEqual(DEFAULT_PHARMACY_POLICY);
  });

  it("reads saved values and drops broken ones", () => {
    const policy = pharmacyPolicyOf({
      cashierMaxDiscountBp: 500,
      companyMaxDiscountBp: { co_square: 300, co_bad: 20_000, "": 100 },
      rx: { antibiotic: "ask", psychotropic: "nope" },
      receiptSignatureLine: false,
    });
    expect(policy.cashierMaxDiscountBp).toBe(500);
    expect(policy.companyMaxDiscountBp).toEqual({ co_square: 300 });
    expect(policy.rx).toEqual({
      antibiotic: "ask",
      psychotropic: "record",
      narcotic: "require",
    });
    expect(policy.receiptSignatureLine).toBe(false);
    expect(pharmacyPolicyOf({ cashierMaxDiscountBp: 1.5 })).toMatchObject({
      cashierMaxDiscountBp: 1000,
    });
  });

  it("a narcotic is always require, whatever is saved", () => {
    expect(rxLevelsOf({ narcotic: "record" }).narcotic).toBe("require");
    expect(pharmacyPolicyOf({ rx: { narcotic: "ask" } }).rx.narcotic).toBe(
      "require",
    );
  });

  it("the gate mirrored on the store: cap, default, DNC licence present, levels", () => {
    expect(
      pharmacyGateOf(
        { cashierMaxDiscountBp: 700, defaultDiscountBp: 200 },
        { dncLicenceNo: "DNC-1" },
      ),
    ).toEqual({
      cashierMaxDiscountBp: 700,
      defaultDiscountBp: 200,
      dncLicence: true,
      rx: DEFAULT_PHARMACY_POLICY.rx,
    });
    expect(pharmacyGateOf(undefined, { dncLicenceNo: "  " }).dncLicence).toBe(
      false,
    );
    const gate = pharmacyGateOf({ rx: { antibiotic: "require" } }, {});
    expect(pharmacyGateFrom(JSON.parse(JSON.stringify(gate)))).toEqual(gate);
    expect(pharmacyGateFrom(null)).toEqual({
      cashierMaxDiscountBp: 1000,
      defaultDiscountBp: 0,
      dncLicence: false,
      rx: DEFAULT_PHARMACY_POLICY.rx,
    });
  });
});
