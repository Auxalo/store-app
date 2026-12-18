import { describe, expect, it } from "vitest";
import {
  profitGroupLabel,
  type RegisterReport,
  registerCsvRows,
} from "../registers";

/** What the register exports write: names, taka and a word for a patient this copy lacks. */

describe("register CSV", () => {
  it("purchase money is in taka, as on screen", () => {
    const report = {
      kind: "purchase",
      rows: [
        {
          serial: 1,
          purchaseId: "p1",
          itemIndex: 0,
          date: "2026-12-01",
          supplier: "Depot",
          invoiceRef: "INV-1",
          purchaseNo: "P-1",
          product: "Napa",
          manufacturer: "Beximco",
          batchNo: "B1",
          expiry: "2028-01-31",
          unit: "strip",
          qty: 10_000,
          freeQty: 1_000,
          tp: 850,
          mrp: 1_200,
          mrpPer: 1,
          voided: false,
        },
      ],
    } as unknown as RegisterReport;
    expect(registerCsvRows(report)[0]).toMatchObject({
      qty: 10,
      freeQty: 1,
      tp: 8.5,
      mrp: 12,
    });
  });

  it("a patient this device does not hold is said so, not left blank", () => {
    const row = {
      serial: 1,
      saleId: "s1",
      date: "2026-12-01T10:00:00Z",
      invoiceNo: "INV-1",
      kinds: ["antibiotic"],
      patient: "",
      patientHidden: true,
      patientAge: null,
      patientPhone: "",
      doctor: "Dr",
      doctorRegNo: "",
      rxDate: "",
      rxRef: "",
      medicines: [],
      noRxReason: "",
      repeat: false,
      flags: [],
      seller: "u1",
      voided: false,
    };
    const report = { kind: "dispensing", rows: [row] } as RegisterReport;
    expect(
      registerCsvRows(report, { hiddenPatient: "not here" })[0].patient,
    ).toBe("not here");
    const shown = {
      kind: "dispensing",
      rows: [{ ...row, patient: "Rahim", patientHidden: false }],
    } as RegisterReport;
    expect(
      registerCsvRows(shown, { hiddenPatient: "not here" })[0].patient,
    ).toBe("Rahim");
  });
});

describe("profit group names", () => {
  const names = {
    productName: (id: string) => (id === "p1" ? "Napa 500" : undefined),
    companyName: (id: string) => (id === "cmp_1" ? "Square" : undefined),
    noCompany: "No company",
  };
  it("a product's name, a company's name, the typed company, or none", () => {
    expect(profitGroupLabel("p1", "product", names)).toBe("Napa 500");
    expect(profitGroupLabel("cmp_1", "company", names)).toBe("Square");
    expect(profitGroupLabel("t:Acme Labs", "company", names)).toBe("Acme Labs");
    expect(profitGroupLabel("", "company", names)).toBe("No company");
    // Not known yet: the key itself.
    expect(profitGroupLabel("p9", "product", names)).toBe("p9");
  });
});
