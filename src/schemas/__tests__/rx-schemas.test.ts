import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  entityIdsOf,
  SYNC_COLLECTIONS,
} from "@/commands/definitions";
import { rxRecordOf } from "@/lib/rx";
import { customerCreateInput, customerUpdateInput } from "../customer";
import { rxBlockInput, rxBlockPayload, rxRecordSchema } from "../rx";
import { saleCreateInput, saleCreatePayload, saleLineInput } from "../sale";
import { settingSetInput } from "../setting";

const line = {
  productId: "p1",
  productName: "Napa",
  unit: "pcs",
  qty: 1000,
  listPrice: 100,
  unitPrice: 100,
};
const sale = { id: "s1", lines: [line], tendered: 100 };

describe("pharmacy.policy (Phase 2 keys)", () => {
  const ok = (value: unknown) =>
    settingSetInput.safeParse({ key: "pharmacy.policy", value }).success;
  it("takes the new keys", () => {
    expect(
      ok({
        defaultDiscountBp: 0,
        cashierMaxDiscountBp: 1000,
        companyMaxDiscountBp: { co_1: 500 },
        rx: { antibiotic: "ask", psychotropic: "record", narcotic: "require" },
        receiptSignatureLine: true,
      }),
    ).toBe(true);
    expect(ok({ rx: { antibiotic: "require" } })).toBe(true);
  });
  it("refuses broken ones", () => {
    expect(ok({ cashierMaxDiscountBp: 10_001 })).toBe(false);
    expect(ok({ companyMaxDiscountBp: { co_1: -1 } })).toBe(false);
    expect(ok({ companyMaxDiscountBp: { "": 1 } })).toBe(false);
    expect(ok({ rx: { antibiotic: "never" } })).toBe(false);
    expect(ok({ receiptSignatureLine: "yes" })).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: 501 }, (_, i) => [`c${i}`, 1]),
    );
    expect(ok({ companyMaxDiscountBp: many })).toBe(false);
  });
});

describe("sale line note and rx block", () => {
  it("a grocery sale parses exactly as before (no new keys)", () => {
    const parsed = saleCreateInput.parse(sale);
    expect("rx" in parsed && parsed.rx !== undefined).toBe(false);
    expect(parsed.lines[0]).not.toHaveProperty("lineNote");
    const payload = saleCreatePayload.parse({ ...sale, invoiceNo: "INV-1" });
    expect(payload.rx).toBeUndefined();
    expect(payload.lines[0].lineNote).toBeUndefined();
  });

  it("a line note up to 60 characters on the device", () => {
    expect(
      saleLineInput.safeParse({ ...line, lineNote: "Napa-র বদলে" }).success,
    ).toBe(true);
    expect(
      saleLineInput.safeParse({ ...line, lineNote: "x".repeat(61) }).success,
    ).toBe(false);
  });

  it("the server never refuses a sale for its note or its rx block", () => {
    const payload = saleCreatePayload.parse({
      ...sale,
      invoiceNo: "INV-1",
      lines: [{ ...line, lineNote: 42 }],
      rx: { patient: { name: 7, age: "old" }, doctor: "nobody", rxDate: 5 },
    });
    expect(payload.lines[0].lineNote).toBeUndefined();
    expect(payload.rx).toEqual({
      patient: { name: "" },
      doctor: { name: "" },
    });
    expect(
      saleCreatePayload.parse({ ...sale, invoiceNo: "INV-1", rx: "junk" }).rx,
    ).toBeUndefined();
    expect(rxBlockPayload.parse(undefined)).toBeUndefined();
  });

  it("the device's rx block", () => {
    const rx = rxBlockInput.parse({
      patient: { name: " Rahima ", age: 54 },
      doctor: { name: "Dr. Alam", regNo: "A-1" },
      rxDate: "2026-12-01",
    });
    expect(rx.patient.name).toBe("Rahima");
    expect(rxBlockInput.parse({})).toEqual({
      patient: { name: "" },
      doctor: { name: "" },
    });
    expect(rxBlockInput.safeParse({ rxDate: "01/12/2026" }).success).toBe(
      false,
    );
    expect(
      rxBlockInput.safeParse({ patient: { name: "x", age: 200 } }).success,
    ).toBe(false);
    const parsed = saleCreateInput.parse({
      ...sale,
      rx: { noRxReason: "emergency" },
    });
    expect(parsed.rx?.noRxReason).toBe("emergency");
  });

  it("the record a sale writes fits the stored schema", () => {
    const record = rxRecordOf({
      id: "s1",
      invoiceNo: "INV-1",
      createdBy: "u1",
      createdAt: "2026-12-17T10:00:00.000Z",
      rx: rxBlockInput.parse({
        patient: { name: "P" },
        doctor: { name: "D", regNo: "1" },
      }),
      lines: [{ ...line, ph: { rx: "narcotic", gen: "Morphine" } }],
    });
    expect(rxRecordSchema.safeParse(record).success).toBe(true);
  });
});

describe("customer discount", () => {
  it("optional, 0..10000 bp", () => {
    const base = { id: "c1", name: "Dr. Village" };
    expect(customerCreateInput.parse(base)).not.toHaveProperty("discountBp");
    expect(
      customerCreateInput.parse({ ...base, discountBp: 1200 }).discountBp,
    ).toBe(1200);
    expect(
      customerCreateInput.safeParse({ ...base, discountBp: 10_001 }).success,
    ).toBe(false);
    expect(
      customerUpdateInput.safeParse({ id: "c1", changes: { discountBp: 0 } })
        .success,
    ).toBe(true);
  });
});

describe("rx records sync", () => {
  it("is a sync collection", () => {
    expect(SYNC_COLLECTIONS).toContain("rxRecords");
  });

  it("sale.create names its rx record only when it has one; a void does not", () => {
    const base = { id: "s1", customerId: null, lines: [{ productId: "p1" }] };
    expect(entityIdsOf("sale.create", base)).toEqual(["s1", "p1"]);
    expect(
      entityIdsOf("sale.create", { ...base, rx: { patient: { name: "x" } } }),
    ).toEqual(["s1", "p1", "s1:rx"]);
    expect(
      entityIdsOf("sale.void", {
        saleId: "s1",
        customerId: null,
        lines: [{ productId: "p1" }],
      }),
    ).toEqual(["s1", "p1"]);
    expect(COMMANDS["sale.create"].collection).toBe("sales");
  });
});
