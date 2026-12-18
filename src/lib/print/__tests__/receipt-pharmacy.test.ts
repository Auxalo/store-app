import { describe, expect, it } from "vitest";
import type { Sale, SaleItem } from "@/db/local/types";
import { createFormat } from "@/lib/format";
import {
  buildReceiptModel,
  receiptLineDetail,
  saysPricesIncludeVat,
} from "../receipt-model";

const sale = {
  id: "s1",
  invoiceNo: "INV-1",
  customerId: null,
  customerName: "",
  subtotal: 30_332,
  discount: 0,
  total: 30_300,
  rounding: -32,
  paid: 30_300,
  due: 0,
  tendered: 30_300,
  paymentMethod: "cash",
  status: "active",
  createdAt: "2026-12-01T10:00:00.000Z",
} as unknown as Sale;

const items = [
  {
    id: "i1",
    productName: "Seclo 20",
    unit: "strip",
    qty: 2000,
    factor: 10,
    unitPrice: 15_166,
    listPrice: 15_166,
    discount: 0,
    lineTotal: 30_332,
    priceRef: { batchId: null, mrp: 45_500, mrpPer: 30 },
  },
] as unknown as SaleItem[];

const model = (over: { sale?: Partial<Sale>; items?: SaleItem[] } = {}) =>
  buildReceiptModel({
    sale: { ...sale, ...over.sale },
    items: over.items ?? items,
    storeName: "Shop",
    profile: { name: "", address: "", phone: "" },
    footer: "",
    t: (key) => (key === "pricesIncludeVat" ? "All prices include VAT" : key),
    tu: (unit) => (unit === "strip" ? "strip" : unit),
    tp: (m) => m,
    f: createFormat({ locale: "en" }),
  });

describe("a pharmacy receipt", () => {
  it("reads each line in the unit it was sold in, at the price of that unit", () => {
    const line = model().items[0];
    expect(line.detail).toBe("2 strip × ৳151.66");
    expect(line.amount).toContain("303.32");
  });

  it("counts a strip line as 2 items, not 20 tablets", () => {
    expect(model().meta).toContain("itemCount: 2");
  });

  it("says that all prices include VAT when the sale was priced from MRPs; a grocery receipt does not", () => {
    expect(model().note).toBe("All prices include VAT");
    const grocery = items.map(({ priceRef: _, ...item }) => item) as SaleItem[];
    expect(model({ items: grocery }).note).toBeUndefined();
  });

  it("never says so on a sale whose tax was added on top (an older sale, reprinted after a switch)", () => {
    expect(model({ sale: { taxInclusive: false } }).note).toBeUndefined();
    expect(saysPricesIncludeVat({ taxInclusive: false }, items)).toBe(false);
    expect(saysPricesIncludeVat({}, items)).toBe(true);
  });

  it("shows a line's own discount, so the shared text adds up to the line amount", () => {
    const f = createFormat({ locale: "en" });
    const tu = (unit: string) => unit;
    const discounted = { ...items[0], discount: 758, lineTotal: 14_408 };
    expect(receiptLineDetail({ ...discounted, qty: 1000 }, tu, f)).toBe(
      "1 strip × ৳151.66 − ৳7.58",
    );
    expect(receiptLineDetail(items[0], tu, f)).toBe("2 strip × ৳151.66");
    expect(model({ items: [discounted] }).items[0].detail).toBe(
      "2 strip × ৳151.66 − ৳7.58",
    );
  });
});

describe("a pharmacy receipt's notes and footer", () => {
  const withPharmacy = (patientName?: string) =>
    buildReceiptModel({
      sale,
      items,
      storeName: "Shop",
      profile: { name: "", address: "", phone: "" },
      footer: "",
      t: (key) => key,
      tu: (unit) => unit,
      tp: (m) => m,
      f: createFormat({ locale: "en" }),
      patientName,
      pharmacy: {
        header: () => [],
        batchLine: () => null,
        lineNotes: () => ["(instead of Napa)", "Complete the full course"],
        footer: (_items, name) => [
          ...(name ? [`Patient: ${name}`] : []),
          "Signature: ____",
        ],
      },
    });

  it("puts a line's notes under it and the patient and signature lines at the bottom", () => {
    const m = withPharmacy("Rahim");
    expect(m.items[0].notes).toEqual([
      "(instead of Napa)",
      "Complete the full course",
    ]);
    expect(m.extra).toEqual(["Patient: Rahim", "Signature: ____"]);
  });

  it("adds nothing for a grocery receipt", () => {
    const m = model();
    expect(m.items[0].notes).toBeUndefined();
    expect(m.extra).toBeUndefined();
  });
});
