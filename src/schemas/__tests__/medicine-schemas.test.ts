import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  entityIdsOf,
  SYNC_COLLECTIONS,
} from "@/commands/definitions";
import {
  catalogChunkPath,
  catalogChunkRow,
  catalogManifestSchema,
} from "../catalog";
import {
  medicineCreateInput,
  medicineOpeningMovementId,
  medicineQuickAddInput,
  medicineUpdateInput,
  medicineUpdatePayload,
  pharmacyChangesSchema,
  pharmacyProductRowSchema,
  productRebaseInput,
  productRebasePayload,
} from "../medicine";
import { STOCK_MOVEMENT_TYPES } from "../product";
import { saleLineInput, saleLinePayload } from "../sale";

const strips = [
  { unit: "strip", base: 10 },
  { unit: "box", base: 100 },
];
const napaProduct = {
  id: "p-napa",
  name: "Napa 500 mg Tab",
  unit: "tab",
  packs: strips,
  mrp: 12_000,
  mrpPer: 10,
  aliases: "Paracetamol 500 mg Beximco",
};

describe("catalog rows and manifest", () => {
  it("parses each kind of chunk row and drops unknown keys", () => {
    const item = catalogChunkRow.parse({
      t: "item",
      id: "01J0NAPA500",
      v: 3,
      brand: "Napa",
      companyId: "co-beximco",
      formId: "tab",
      strength: "500 mg",
      genericIds: ["g-paracetamol"],
      genericText: "Paracetamol 500 mg",
      status: "active",
      tok: ["500", "500mg", "napa", "paracetamol", "tab"],
      somethingNew: true,
    });
    expect(item).toMatchObject({
      t: "item",
      rx: "unknown",
      system: "allopathic",
      coldChain: false,
      packs: [],
      dar: [],
    });
    expect(item).not.toHaveProperty("somethingNew");
    expect(
      catalogChunkRow.parse({ t: "generic", id: "g1", name: "Paracetamol" }),
    ).toMatchObject({ tok: [] });
    expect(
      catalogChunkRow.parse({ t: "company", id: "c1", name: "Beximco" }),
    ).toMatchObject({ short: "", status: "active" });
    expect(
      catalogChunkRow.parse({
        t: "form",
        id: "tab",
        name: "Tablet",
        base: "tab",
      }),
    ).toMatchObject({ splittable: false });
    expect(catalogChunkRow.safeParse({ t: "drug", id: "x" }).success).toBe(
      false,
    );
    expect(
      catalogChunkRow.safeParse({ t: "item", id: "x", status: "weird" })
        .success,
    ).toBe(false);
  });

  it("a manifest lists chunks with a sha256 each", () => {
    const sha = "a".repeat(64);
    const manifest = catalogManifestSchema.parse({
      version: 4,
      schema: 1,
      chunks: [{ url: catalogChunkPath(4, 0), rows: 2000, sha256: sha }],
    });
    expect(manifest.chunks[0].url).toBe("/api/catalog/chunk/4/0");
    expect(
      catalogManifestSchema.safeParse({
        version: 4,
        schema: 1,
        chunks: [{ url: "/x", rows: 1, sha256: "nothex" }],
      }).success,
    ).toBe(false);
  });
});

describe("medicine.create", () => {
  it("a catalog medicine with its pack, MRP and the :ph record", () => {
    const parsed = medicineCreateInput.parse({
      product: napaProduct,
      pharmacy: { catalogId: "01J0NAPA500", rxClass: "otc" },
    });
    expect(parsed.product.purchasePrice).toBe(0);
    expect(parsed.pharmacy).toMatchObject({
      catalogId: "01J0NAPA500",
      overrides: [],
    });
    expect(
      entityIdsOf("medicine.create", {
        ...parsed,
        opening: { batchId: "b_x" },
      }),
    ).toEqual(["p-napa", "p-napa:ph", "b_x"]);
    expect(entityIdsOf("medicine.create", parsed)).toEqual([
      "p-napa",
      "p-napa:ph",
    ]);
    expect(medicineOpeningMovementId("p-napa")).toBe("p-napa:m0");
  });

  it("a custom medicine (not in the catalog) needs a price; packs are checked", () => {
    const custom = medicineCreateInput.safeParse({
      product: { id: "p1", name: "Local syrup", unit: "bottle" },
      pharmacy: {},
    });
    expect(custom.success).toBe(false);
    expect(
      medicineCreateInput.parse({
        product: {
          id: "p1",
          name: "Local syrup",
          unit: "bottle",
          sellingPrice: 9000,
        },
        pharmacy: {},
      }).pharmacy.catalogId,
    ).toBeNull();
    expect(
      medicineCreateInput.safeParse({
        product: {
          ...napaProduct,
          packs: [
            { unit: "strip", base: 10 },
            { unit: "box", base: 25 },
          ],
        },
        pharmacy: { catalogId: "c" },
      }).success,
    ).toBe(false);
  });

  it("an opening batch needs an expiry", () => {
    const base = {
      product: napaProduct,
      pharmacy: { catalogId: "c" },
    };
    expect(
      medicineCreateInput.safeParse({
        ...base,
        opening: { factor: 10, qty: 5000, batchId: "b_1" },
      }).success,
    ).toBe(false);
    expect(
      medicineCreateInput.parse({
        ...base,
        opening: {
          factor: 10,
          qty: 5000,
          batchId: "b_1",
          expiry: "2027-07-31",
        },
      }).opening,
    ).toMatchObject({ batchNo: "", mfgDate: null });
  });
});

describe("medicine.update", () => {
  it("product changes, pharmacy changes, or both; never nothing", () => {
    expect(medicineUpdateInput.safeParse({ id: "p-napa" }).success).toBe(false);
    expect(
      medicineUpdateInput.safeParse({ id: "p", pharmacy: { shelf: "A3" } })
        .success,
    ).toBe(true);
    expect(
      medicineUpdateInput.safeParse({
        id: "p",
        changes: { sellingPrice: 0 },
      }).success,
    ).toBe(false);
    const payload = medicineUpdatePayload.parse({
      id: "p",
      changes: { name: "Napa 500" },
      baseVersion: 3,
    });
    expect(payload.phBaseVersion).toBe(0);
    expect(entityIdsOf("medicine.update", payload)).toEqual(["p", "p:ph"]);
  });

  it("the owner's banned override needs a reason; null clears it", () => {
    expect(
      pharmacyChangesSchema.safeParse({ bannedOk: { v: 7, reason: "" } })
        .success,
    ).toBe(false);
    expect(
      pharmacyChangesSchema.parse({
        bannedOk: { v: 7, reason: "DGDA letter" },
      }).bannedOk,
    ).toEqual({ v: 7, reason: "DGDA letter" });
    expect(pharmacyChangesSchema.parse({ bannedOk: null }).bannedOk).toBeNull();
    expect(
      pharmacyChangesSchema.safeParse({ rxClass: "vitamin" }).success,
    ).toBe(false);
  });

  it("a pharmacy record's id is its product's with :ph", () => {
    expect(
      pharmacyProductRowSchema.safeParse({
        id: "p1:ph",
        productId: "p1",
        catalogId: "c1",
      }).success,
    ).toBe(true);
    expect(
      pharmacyProductRowSchema.safeParse({
        id: "p1",
        productId: "p1",
        catalogId: "c1",
      }).success,
    ).toBe(false);
  });
});

describe("medicine.quickAdd", () => {
  it("a cashier adds a catalog item with its pack and MRP (sale.create)", () => {
    expect(COMMANDS["medicine.quickAdd"].permission).toBe("sale.create");
    const parsed = medicineQuickAddInput.parse({
      id: "p2",
      catalogId: "01J0SECLO20",
      name: "Seclo 20 mg Cap",
      unit: "cap",
      packs: [{ unit: "strip", base: 10 }],
      mrp: 6000,
      mrpPer: 10,
    });
    expect(parsed).toMatchObject({ aliases: "", nameBn: "" });
    expect(entityIdsOf("medicine.quickAdd", parsed)).toEqual(["p2", "p2:ph"]);
    // The MRP is required, and so is the catalog item.
    expect(
      medicineQuickAddInput.safeParse({ ...parsed, mrp: undefined }).success,
    ).toBe(false);
    expect(
      medicineQuickAddInput.safeParse({ ...parsed, catalogId: "" }).success,
    ).toBe(false);
  });
});

describe("product.rebase", () => {
  const rebase = {
    id: "op1",
    fromId: "p-old",
    newProduct: { ...napaProduct, id: "p-new" },
    factor: 10,
  };

  it("names the operation, the old and the new product (and the new :ph when linked)", () => {
    expect(COMMANDS["product.rebase"].permission).toBe("product.edit");
    const parsed = productRebaseInput.parse(rebase);
    expect(entityIdsOf("product.rebase", parsed)).toEqual([
      "op1",
      "p-old",
      "p-new",
    ]);
    expect(
      entityIdsOf("product.rebase", {
        ...parsed,
        pharmacy: { catalogId: "c" },
      }),
    ).toEqual(["op1", "p-old", "p-new", "p-new:ph"]);
    expect(productRebasePayload.parse({ ...rebase, qty: 5000 }).qty).toBe(5000);
  });

  it("refuses rebasing a product onto itself or by a zero factor", () => {
    expect(
      productRebaseInput.safeParse({
        ...rebase,
        newProduct: { ...rebase.newProduct, id: "p-old" },
      }).success,
    ).toBe(false);
    expect(productRebaseInput.safeParse({ ...rebase, factor: 0 }).success).toBe(
      false,
    );
    expect(STOCK_MOVEMENT_TYPES).toEqual(
      expect.arrayContaining(["rebase_out", "rebase_in"]),
    );
  });
});

describe("contracts", () => {
  it("pharmacyProducts syncs; the medicine commands and their permissions", () => {
    expect(SYNC_COLLECTIONS).toContain("pharmacyProducts");
    expect(COMMANDS["medicine.create"].permission).toBe("product.create");
    expect(COMMANDS["medicine.update"].permission).toBe("product.edit");
    for (const type of [
      "medicine.create",
      "medicine.update",
      "medicine.quickAdd",
      "product.rebase",
    ] as const)
      expect(COMMANDS[type].collection).toBe("products");
  });
});

describe("sale line ph snapshot", () => {
  const line = {
    productId: "p",
    productName: "Napa",
    unit: "strip",
    factor: 10,
    qty: 1000,
    listPrice: 1200,
    unitPrice: 1200,
  };

  it("the device writes a valid class and generic", () => {
    expect(
      saleLineInput.parse({ ...line, ph: { rx: "otc", gen: "Paracetamol" } })
        .ph,
    ).toEqual({ rx: "otc", gen: "Paracetamol" });
    expect(saleLineInput.parse(line).ph).toBeUndefined();
    expect(
      saleLineInput.safeParse({ ...line, ph: { rx: "x", gen: "" } }).success,
    ).toBe(false);
  });

  it("the server never refuses a pushed sale for it", () => {
    expect(saleLinePayload.safeParse({ ...line, ph: "garbage" }).success).toBe(
      true,
    );
    expect(
      saleLinePayload.parse({ ...line, ph: "garbage" }).ph,
    ).toBeUndefined();
    expect(
      saleLinePayload.parse({ ...line, ph: { rx: "future-class", gen: 5 } }).ph,
    ).toEqual({ rx: "future-class", gen: "" });
    expect(saleLinePayload.parse(line).ph).toBeUndefined();
  });
});
