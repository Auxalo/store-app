import { describe, expect, it } from "vitest";
import { COMMANDS, OP_SCHEMA_VERSION } from "@/commands/definitions";
import {
  productChangesSchema,
  productCreateInput,
  productCreatePayload,
  productUpdateInput,
} from "../product";
import { saleReturnInput, saleReturnPayload } from "../return";
import { saleCreatePayload } from "../sale";
import { settingSetInput, settingSetPayload } from "../setting";
import { unitSaveInput } from "../unit";

const product = {
  id: "p1",
  name: "Napa",
  unit: "tab",
  purchasePrice: 100,
  sellingPrice: 120,
  openingMovementId: "m1",
};

describe("product pharmacy fields", () => {
  it("a grocery product gets none of them", () => {
    const parsed = productCreatePayload.parse({ ...product, unit: "pcs" });
    for (const key of ["packs", "mrp", "mrpPer", "aliases", "maxDiscountBp"])
      expect(parsed).not.toHaveProperty(key);
  });

  it("keeps packs, MRP, aliases and the discount limit", () => {
    const parsed = productCreateInput.parse({
      ...product,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 510 },
      ],
      mrp: 120,
      mrpPer: 1,
      aliases: "paracetamol 500 beximco",
      maxDiscountBp: 0,
    });
    expect(parsed.packs).toHaveLength(2);
    expect(parsed.mrp).toBe(120);
    expect(parsed.maxDiscountBp).toBe(0);
  });

  it("refuses bad packs and an MRP printed for more than the biggest level", () => {
    expect(
      productCreateInput.safeParse({
        ...product,
        packs: [
          { unit: "strip", base: 10 },
          { unit: "box", base: 25 },
        ],
      }).success,
    ).toBe(false);
    expect(
      productCreateInput.safeParse({
        ...product,
        packs: [{ unit: "tab", base: 10 }],
      }).success,
    ).toBe(false);
    expect(
      productCreateInput.safeParse({
        ...product,
        packs: [{ unit: "strip", base: 10 }],
        mrp: 1200,
        mrpPer: 20,
      }).success,
    ).toBe(false);
    expect(
      productUpdateInput.safeParse({
        id: "p1",
        changes: { packs: [{ unit: "strip", base: 1 }] },
      }).success,
    ).toBe(false);
  });

  it("an edit can clear the MRP and stays minimal", () => {
    expect(productChangesSchema.parse({ mrp: null, mrpPer: null })).toEqual({
      mrp: null,
      mrpPer: null,
    });
  });
});

describe("sale lines in pack levels", () => {
  const sale = {
    id: "s1",
    invoiceNo: "A-1",
    lines: [
      {
        productId: "p1",
        productName: "Napa",
        unit: "strip",
        qty: 1000,
        listPrice: 1200,
        unitPrice: 1200,
      },
    ],
    tendered: 1200,
  };

  it("an older line (no factor) reads as factor 1 without a price reference", () => {
    const parsed = saleCreatePayload.parse(sale);
    expect(parsed.lines[0].factor).toBe(1);
    expect(parsed.lines[0].priceRef).toBeUndefined();
  });

  it("keeps the factor and the MRP the line was priced from", () => {
    const parsed = saleCreatePayload.parse({
      ...sale,
      lines: [
        {
          ...sale.lines[0],
          factor: 10,
          priceRef: { batchId: null, mrp: 120, mrpPer: 1 },
        },
      ],
    });
    expect(parsed.lines[0].factor).toBe(10);
    expect(parsed.lines[0].priceRef).toEqual({
      batchId: null,
      mrp: 120,
      mrpPer: 1,
    });
  });

  it("rounding may take off up to 99 poisha", () => {
    expect(
      saleCreatePayload.safeParse({ ...sale, rounding: -99, tendered: 1101 })
        .success,
    ).toBe(true);
    expect(
      saleCreatePayload.safeParse({ ...sale, rounding: -100 }).success,
    ).toBe(false);
    expect(saleCreatePayload.safeParse({ ...sale, rounding: 51 }).success).toBe(
      false,
    );
  });

  it("the op schema version is 2", () => {
    expect(OP_SCHEMA_VERSION).toBe(2);
  });
});

describe("return lines in base units", () => {
  const ret = {
    id: "r1",
    saleId: "s1",
    lines: [
      {
        itemIndex: 0,
        productId: "p1",
        productName: "Napa",
        unit: "tab",
        qty: 4000,
        unitPrice: 1200,
      },
    ],
  };

  it("an older return has neither factor nor qtyBase", () => {
    const parsed = saleReturnPayload.parse({
      ...ret,
      returnNo: "R-1",
      customerId: null,
    });
    expect(parsed.lines[0]).not.toHaveProperty("factor");
    expect(parsed.lines[0]).not.toHaveProperty("qtyBase");
  });

  it("qtyBase must be qty × factor on a new return", () => {
    const line = (factor: number, qtyBase: number) => ({
      ...ret,
      lines: [{ ...ret.lines[0], factor, qtyBase }],
    });
    expect(saleReturnInput.safeParse(line(1, 4000)).success).toBe(true);
    expect(saleReturnInput.safeParse(line(10, 40_000)).success).toBe(true);
    expect(saleReturnInput.safeParse(line(10, 4000)).success).toBe(false);
  });

  it("the pushed payload is held to the same rule (the server trusts qtyBase)", () => {
    const pushed = (factor: number, qtyBase: number) => ({
      ...ret,
      returnNo: "R-1",
      customerId: null,
      lines: [{ ...ret.lines[0], qty: 1000, factor, qtyBase }],
    });
    expect(saleReturnPayload.safeParse(pushed(10, 10_000)).success).toBe(true);
    // "1 tablet" that would refund and restock a whole strip.
    expect(saleReturnPayload.safeParse(pushed(1, 10_000)).success).toBe(false);
  });
});

describe("settings with a shape", () => {
  it("business type is retail or pharmacy", () => {
    expect(
      settingSetInput.safeParse({
        key: "store.businessType",
        value: "pharmacy",
      }).success,
    ).toBe(true);
    expect(
      settingSetInput.safeParse({ key: "store.businessType", value: "bakery" })
        .success,
    ).toBe(false);
    expect(
      settingSetPayload.safeParse({
        key: "store.businessType",
        value: 1,
        baseVersion: 0,
      }).success,
    ).toBe(false);
  });

  it("cash rounding and the pharmacy policy", () => {
    const ok = (key: string, value: unknown) =>
      settingSetInput.safeParse({ key, value }).success;
    expect(ok("store.cashRounding", { mode: "nearestCapped", step: 100 })).toBe(
      true,
    );
    expect(ok("store.cashRounding", { mode: "up", step: 100 })).toBe(false);
    expect(ok("store.cashRounding", { mode: "down", step: 1000 })).toBe(false);
    expect(ok("pharmacy.policy", {})).toBe(true);
    expect(ok("pharmacy.policy", { defaultDiscountBp: 500 })).toBe(true);
    expect(ok("pharmacy.policy", { defaultDiscountBp: 10_001 })).toBe(false);
  });

  it("any other key takes any JSON, as before", () => {
    expect(
      COMMANDS["setting.set"].input.safeParse({
        key: "store.name",
        value: { anything: [1, "two"] },
      }).success,
    ).toBe(true);
  });
});

describe("pharmacy units", () => {
  it("are counted in whole numbers", () => {
    expect(
      unitSaveInput.safeParse({ code: "tab", name: "", decimals: 0 }).success,
    ).toBe(true);
    expect(
      unitSaveInput.safeParse({ code: "tab", name: "", decimals: 2 }).success,
    ).toBe(false);
    expect(
      unitSaveInput.safeParse({ code: "kg", name: "", decimals: 3 }).success,
    ).toBe(true);
  });
});
