import { describe, expect, it } from "vitest";
import { lineNets, refundAmounts } from "../refund";
import { computeTotals, roundingFor } from "../sale-math";
import {
  NO_TAX,
  receiptTaxLine,
  type TaxConfig,
  taxConfigOf,
  taxForProduct,
} from "../tax";

const iva22 = { taxRate: 2200, taxName: "IVA" };
const iva10 = { taxRate: 1000, taxName: "IVA" };
const vat15 = { taxRate: 1500, taxName: "VAT" };

describe("tax in prices (Italy)", () => {
  it("the total stays the shelf price; the tax inside it is shown per rate", () => {
    const t = computeTotals(
      [{ qty: 1000, unitPrice: 1000, discount: 0, ...iva22 }],
      0,
      Number.MAX_SAFE_INTEGER,
      0,
      0,
      true,
    );
    expect(t.total).toBe(1000);
    expect(t.tax).toBe(180);
    expect(t.taxes).toEqual([{ name: "IVA", rate: 2200, base: 820, tax: 180 }]);
  });

  it("mixed rates and an untaxed item: one row per rate, the untaxed item adds none", () => {
    const t = computeTotals(
      [
        { qty: 1000, unitPrice: 1220, discount: 0, ...iva22 },
        { qty: 2000, unitPrice: 550, discount: 0, ...iva10 },
        { qty: 1000, unitPrice: 300, discount: 0 },
      ],
      0,
      0,
      0,
      0,
      true,
    );
    expect(t.total).toBe(1220 + 1100 + 300);
    expect(t.taxes).toEqual([
      { name: "IVA", rate: 2200, base: 1000, tax: 220 },
      { name: "IVA", rate: 1000, base: 1000, tax: 100 },
    ]);
  });

  it("a bill discount lowers the tax with it", () => {
    const t = computeTotals(
      [{ qty: 1000, unitPrice: 1220, discount: 0, ...iva22 }],
      122,
      0,
      0,
      0,
      true,
    );
    expect(t.total).toBe(1098);
    expect(t.tax).toBe(198);
  });

  it("cash rounding comes after the tax", () => {
    const lines = [{ qty: 1000, unitPrice: 509, discount: 0, ...iva22 }];
    expect(roundingFor(lines, 0, 5, true)).toBe(1);
  });
});

describe("tax added on top (Bangladesh)", () => {
  it("100 + 15% VAT = 115", () => {
    const t = computeTotals(
      [{ qty: 1000, unitPrice: 10_000, discount: 0, ...vat15 }],
      0,
      Number.MAX_SAFE_INTEGER,
      0,
      0,
      false,
    );
    expect(t).toMatchObject({ subtotal: 10_000, tax: 1500, total: 11_500 });
    expect(t.paid).toBe(11_500);
    expect(t.taxes).toEqual([
      { name: "VAT", rate: 1500, base: 10_000, tax: 1500 },
    ]);
  });

  it("a return gives back the item with its tax, and a full return adds up to what was paid", () => {
    const items = [
      { qty: 3000, unitPrice: 10_000, discount: 0, taxRate: 1500 },
      { qty: 1000, unitPrice: 5000, discount: 0 },
    ];
    const paid = computeTotals(
      items.map((i) => ({ ...i, taxName: "VAT" })),
      0,
      0,
      0,
      0,
      false,
    ).total;
    expect(lineNets(items, 0, true)).toEqual([34_500, 5000]);
    const one = refundAmounts(
      items,
      0,
      new Map(),
      [{ itemIndex: 0, qty: 1000 }],
      true,
    );
    expect(one).toEqual([11_500]);
    const all = refundAmounts(
      items,
      0,
      new Map(),
      [
        { itemIndex: 0, qty: 3000 },
        { itemIndex: 1, qty: 1000 },
      ],
      true,
    );
    expect(all[0] + all[1]).toBe(paid);
  });
});

describe("no tax", () => {
  it("sales without tax are as before", () => {
    const t = computeTotals(
      [{ qty: 1000, unitPrice: 1000, discount: 0 }],
      0,
      0,
    );
    expect(t).toMatchObject({ total: 1000, tax: 0, taxes: [] });
  });
});

describe("which tax a product is sold with", () => {
  const config: TaxConfig = {
    enabled: true,
    inclusive: true,
    defaultId: "a",
    rates: [
      { id: "a", name: "IVA", rate: 2200, active: true, categoryIds: [] },
      { id: "b", name: "IVA", rate: 1000, active: true, categoryIds: [] },
      { id: "c", name: "Old", rate: 500, active: false, categoryIds: [] },
    ],
  };
  it("default, its own category, or none", () => {
    expect(taxForProduct("", config)).toEqual({
      taxRate: 2200,
      taxName: "IVA",
    });
    expect(taxForProduct(undefined, config).taxRate).toBe(2200);
    expect(taxForProduct("b", config).taxRate).toBe(1000);
    expect(taxForProduct(NO_TAX, config).taxRate).toBe(0);
  });
  it("a category turned off falls back to the default", () => {
    expect(taxForProduct("c", config).taxRate).toBe(2200);
  });
  it("a product category linked to a tax comes before the default; the product's own choice before both", () => {
    const linked: TaxConfig = {
      ...config,
      rates: config.rates.map((r) =>
        r.id === "b" ? { ...r, categoryIds: ["rice"] } : r,
      ),
    };
    expect(taxForProduct("", linked, "rice").taxRate).toBe(1000);
    expect(taxForProduct("", linked, "oil").taxRate).toBe(2200);
    expect(taxForProduct(NO_TAX, linked, "rice").taxRate).toBe(0);
    expect(taxForProduct("a", linked, "rice").taxRate).toBe(2200);
  });
  it("a deleted tax: its products fall back to the default", () => {
    expect(taxForProduct("gone", config).taxRate).toBe(2200);
  });
  it("tax off: nothing", () => {
    expect(taxForProduct("b", { ...config, enabled: false }).taxRate).toBe(0);
  });
  it("a missing or broken setting is tax off", () => {
    expect(taxConfigOf(null).enabled).toBe(false);
    expect(taxConfigOf({ enabled: true, rates: [{ id: 1 }] }).rates).toEqual(
      [],
    );
  });
});

describe("the receipt's one tax line", () => {
  it("the tax's name and all rates together", () => {
    expect(
      receiptTaxLine(
        {
          tax: 173,
          taxes: [
            { name: "IVA", tax: 104 },
            { name: "IVA", tax: 69 },
          ],
        },
        "Tax",
      ),
    ).toEqual({ label: "IVA", amount: 173 });
  });
  it("different names: the general word", () => {
    expect(
      receiptTaxLine(
        {
          tax: 3,
          taxes: [
            { name: "VAT", tax: 1 },
            { name: "Low", tax: 2 },
          ],
        },
        "Tax",
      )?.label,
    ).toBe("Tax");
  });
  it("no tax: no line", () => {
    expect(receiptTaxLine({}, "Tax")).toBeNull();
  });
});
