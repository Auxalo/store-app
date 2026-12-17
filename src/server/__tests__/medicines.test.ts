import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { pharmacyProductId } from "@/lib/catalog";
import type { OpEnvelope, PushResult } from "@/schemas/sync";
import { readRawDir } from "../../../scripts/catalog/ocl";
import { loadOverrides } from "../../../scripts/catalog/overrides";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  CATALOG_COL,
  catalogVersion,
  invalidateCatalogCache,
  type StoredCatalogItem,
} from "../catalog/store";
import { QUICK_ADD_PER_DAY } from "../commands/medicines";
import { runOnlineCommand } from "../online-commands";
import { handlePull } from "../sync/pull";
import { handlePush } from "../sync/push";

vi.mock("server-only", () => ({}));

let mongo: TestMongo;
let storeId: string;
const users = {} as Record<Role, string>;
const device = randomUUID();
const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Pharmacy");
  for (const role of ["owner", "manager", "cashier"] as const)
    users[role] = await mongo.seedUser(storeId, role);
  await buildCatalog(
    mongo.db,
    await readRawDir(FIXTURES),
    await loadOverrides([
      join(process.cwd(), "scripts", "catalog", "overrides.json"),
      join(FIXTURES, "overrides.json"),
    ]),
  );
  invalidateCatalogCache(mongo.db);
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

let clock = Date.parse("2026-12-02T09:00:00.000Z");
const nextTime = () => {
  clock += 1000;
  return new Date(clock).toISOString();
};
const op = (
  type: string,
  payload: unknown,
  role: Role = "owner",
): OpEnvelope => ({
  operationId: randomUUID(),
  type,
  schemaVersion: OP_SCHEMA_VERSION,
  payload,
  actorUserId: users[role],
  deviceId: device,
  createdAt: nextTime(),
});
async function push(o: OpEnvelope): Promise<PushResult> {
  return (
    await handlePush(
      mongo,
      { storeId, deviceId: device },
      { deviceId: device, appVersion: "9.9.9", ops: [o] },
    )
  ).results[0];
}
const online = (
  role: Role,
  type: string,
  input: unknown,
  baseVersion?: number,
) =>
  runOnlineCommand(
    mongo,
    { id: users[role], role, storeId, deviceId: device },
    { operationId: randomUUID(), type, input, baseVersion },
  );

const col = (name: string) => mongo.db.collection(name);
const doc = (name: string, id: string) =>
  col(name).findOne({ _id: id as never });
async function catalogId(brand: string, strength?: string) {
  const item = await mongo.db
    .collection<StoredCatalogItem>(CATALOG_COL.items)
    .findOne({ brand, ...(strength ? { strength } : {}) });
  if (!item) throw new Error(brand);
  return item;
}

const TAB_PACKS = [
  { unit: "strip", base: 10 },
  { unit: "box", base: 100 },
];
/** A medicine's core product as the add-to-shop sheet sends it. */
const product = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: "Napa 500 mg Tab",
  nameBn: "",
  sku: "",
  barcode: "",
  categoryId: null,
  unit: "tab",
  purchasePrice: 0,
  sellingPrice: 0,
  lowStockThreshold: 0,
  description: "",
  isActive: true,
  taxId: "",
  packs: TAB_PACKS,
  mrp: 1200,
  mrpPer: 10,
  aliases: "Paracetamol 500 mg Beximco",
  ...over,
});
const opening = (productId: string, batchNo: string, qty = 5000) => ({
  unit: "strip",
  factor: 10,
  qty,
  batchId: batchIdFor(
    storeId,
    productId,
    batchIdentity({ batchNo, expiry: "2028-06-30" }),
  ),
  batchNo,
  expiry: "2028-06-30",
  mrp: 1200,
  mrpPer: 10,
});
/** A strip line (pushed or online), from the pool unless batches are given. */
const strip = (
  productId: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  productId,
  productName: "Medicine",
  productNameBn: "",
  unit: "strip",
  factor: 10,
  qty: 1000,
  listPrice: 1200,
  unitPrice: 1200,
  unitCost: 0,
  discount: 0,
  ...over,
});
let invoice = 0;
const sale = (lines: unknown[]) => {
  const id = randomUUID();
  return {
    id,
    invoiceNo: `M-${++invoice}`,
    customerId: null,
    customerName: "",
    lines,
    discount: 0,
    tendered: 1_000_000,
    paymentMethod: "cash",
    notes: "",
  };
};
const onlineSale = (role: Role, lines: unknown[]) => {
  const { invoiceNo: _n, ...input } = sale(lines);
  return online(role, "sale.create", input);
};

async function addMedicine(
  brand: string,
  over: { strength?: string; opening?: string; pharmacy?: object } = {},
) {
  const item = await catalogId(brand, over.strength);
  const id = randomUUID();
  const result = await push(
    op("medicine.create", {
      product: product(id, { name: `${brand} Tab` }),
      pharmacy: { catalogId: item._id, ...over.pharmacy },
      ...(over.opening ? { opening: opening(id, over.opening) } : {}),
    }),
  );
  expect(result.status, JSON.stringify(result)).toBe("applied");
  return { id, item, result };
}

describe("medicine.create", () => {
  it("writes the product and its pharmacy record in one operation, kept in batches", async () => {
    const napa = await catalogId("Napa", "500 mg");
    const id = randomUUID();
    const result = await push(
      op("medicine.create", {
        product: product(id, { trackBatch: false }),
        pharmacy: { catalogId: napa._id },
      }),
    );
    expect(result.status).toBe("applied");
    expect(result.docs?.map((d) => d.collection)).toEqual([
      "products",
      "pharmacyProducts",
    ]);
    expect(await doc("products", id)).toMatchObject({
      storeId,
      trackBatch: true,
      stock: 0,
      mrp: 1200,
      mrpPer: 10,
      sellingPrice: 120,
    });
    expect(await doc("pharmacyProducts", pharmacyProductId(id))).toMatchObject({
      storeId,
      productId: id,
      catalogId: napa._id,
      // The catalog's keys, so the device reads the text live from the catalog.
      genericIds: napa.genericIds,
      companyId: napa.companyId,
      formId: "tab",
      overrides: [],
      version: 1,
    });
    // From now on the shop's pulls include pharmacy records.
    expect((await doc("stores", storeId))?.hasPharmacyData).toBe(true);
    // A retry is the same answer, nothing written twice.
    const again = await push({
      ...op("medicine.create", {}),
      payload: {
        product: product(id),
        pharmacy: { catalogId: napa._id },
      },
    });
    expect(again.status).toBe("applied");
    expect(
      await col("pharmacyProducts").countDocuments({ productId: id }),
    ).toBe(1);
  });

  it("with stock on the shelf: an opening batch and movement in the same operation", async () => {
    const { id } = await addMedicine("Ace", { opening: "A1" });
    const batchId = opening(id, "A1").batchId;
    expect(await doc("batches", batchId)).toMatchObject({
      productId: id,
      qty: 50_000,
      expiry: "2028-06-30",
      mrp: 1200,
    });
    expect(await doc("stockMovements", `${id}:m0`)).toMatchObject({
      type: "opening",
      qtyDelta: 50_000,
      batchId,
    });
    const stored = await doc("products", id);
    expect(stored).toMatchObject({ stock: 50_000 });
    // Counted (no status is "tracked"; the device writes the same).
    expect(stored?.stockStatus ?? "tracked").toBe("tracked");
  });

  it("refuses an unknown catalog item, and a looser class than the catalog's only online", async () => {
    const id = randomUUID();
    expect(
      (
        await push(
          op("medicine.create", {
            product: product(id),
            pharmacy: { catalogId: "no-such-item" },
          }),
        )
      ).error,
    ).toBe("CATALOG_NOT_FOUND");
    const zimax = await catalogId("Zimax");
    expect(zimax.rx).toBe("antibiotic");
    // Online: refused (nothing has happened yet).
    const refused = await online("owner", "medicine.create", {
      product: product(randomUUID()),
      pharmacy: { catalogId: zimax._id, rxClass: "otc" },
    });
    expect(refused).toMatchObject({ ok: false, code: "RX_TOO_LOOSE" });
    // Pushed: the catalog may have changed in between; the looser class is dropped.
    const pushedId = randomUUID();
    expect(
      (
        await push(
          op("medicine.create", {
            product: product(pushedId),
            pharmacy: { catalogId: zimax._id, rxClass: "otc" },
          }),
        )
      ).status,
    ).toBe("applied");
    expect(
      (await doc("pharmacyProducts", pharmacyProductId(pushedId)))?.rxClass,
    ).toBeUndefined();
    // Stricter is the shop's to choose.
    const { id: napaId } = await addMedicine("Napa", {
      strength: "500 mg",
      pharmacy: { rxClass: "rx" },
    });
    expect(
      (await doc("pharmacyProducts", pharmacyProductId(napaId)))?.rxClass,
    ).toBe("rx");
  });

  it("online: a blank SKU gets the next number, like a product", async () => {
    const napa = await catalogId("Napa", "500 mg");
    const id = randomUUID();
    const result = await online("manager", "medicine.create", {
      product: product(id),
      pharmacy: { catalogId: napa._id },
    });
    expect(result.ok).toBe(true);
    expect((await doc("products", id))?.sku).toMatch(/\d+/);
  });
});

describe("medicine.quickAdd (a cashier at the counter)", () => {
  const quick = (id: string, catalog: string, over = {}) => ({
    id,
    catalogId: catalog,
    name: "Fexo 120 mg Tab",
    unit: "tab",
    packs: [{ unit: "strip", base: 10 }],
    mrp: 1000,
    mrpPer: 10,
    aliases: "Fexofenadine 120 mg Square",
    ...over,
  });

  it("is review + uncounted; selling it takes the pool below zero", async () => {
    const fexo = await catalogId("Fexo");
    const id = randomUUID();
    const result = await online(
      "cashier",
      "medicine.quickAdd",
      quick(id, fexo._id),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await doc("products", id)).toMatchObject({
      trackBatch: true,
      stockStatus: "uncounted",
      purchasePrice: 0,
      sellingPrice: 100,
    });
    expect(await doc("pharmacyProducts", pharmacyProductId(id))).toMatchObject({
      catalogId: fexo._id,
      review: true,
      quickAdd: true,
    });
    const sold = await onlineSale("cashier", [
      strip(id, { listPrice: 1000, unitPrice: 1000 }),
    ]);
    expect(sold.ok, JSON.stringify(sold)).toBe(true);
    expect((await doc("products", id))?.stock).toBe(-10_000);
    // A manager's edit is the check it was waiting for.
    const ph = await doc("pharmacyProducts", pharmacyProductId(id));
    expect(
      (
        await online("manager", "medicine.update", {
          id,
          pharmacy: { shelf: "A-3" },
        })
      ).ok,
    ).toBe(true);
    expect(await doc("pharmacyProducts", pharmacyProductId(id))).toMatchObject({
      shelf: "A-3",
      review: false,
      version: (ph?.version as number) + 1,
    });
  });

  it(`allows ${QUICK_ADD_PER_DAY} a day per person`, async () => {
    const fexo = await catalogId("Fexo");
    const since = new Date(clock).toISOString();
    await col("pharmacyProducts").insertMany(
      Array.from({ length: QUICK_ADD_PER_DAY }, (_, i) => ({
        _id: `qa-${i}:ph`,
        storeId,
        productId: `qa-${i}`,
        catalogId: fexo._id,
        quickAdd: true,
        createdBy: users.cashier,
        createdAt: since,
      })) as never,
    );
    const refused = await push(
      op("medicine.quickAdd", quick(randomUUID(), fexo._id), "cashier"),
    );
    expect(refused).toMatchObject({
      status: "rejected",
      error: "RATE_LIMITED",
    });
    // Someone else is not affected.
    expect(
      (
        await push(
          op("medicine.quickAdd", quick(randomUUID(), fexo._id), "manager"),
        )
      ).status,
    ).toBe("applied");
    await col("pharmacyProducts").deleteMany({ _id: /^qa-/ } as never);
  });
});

describe("medicine.update", () => {
  it("links a shop product to the catalog: creates the pharmacy record, keeps it in batches", async () => {
    const id = randomUUID();
    expect(
      (
        await push(
          op("product.create", {
            ...product(id, { name: "Seclo 20" }),
            openingStock: 0,
            openingMovementId: randomUUID(),
          }),
        )
      ).status,
    ).toBe("applied");
    const seclo = await catalogId("Seclo", "20 mg");
    const result = await push(
      op("medicine.update", {
        id,
        pharmacy: { catalogId: seclo._id },
        baseVersion: 1,
        phBaseVersion: 0,
      }),
    );
    expect(result.status, JSON.stringify(result)).toBe("applied");
    expect((await doc("products", id))?.trackBatch).toBe(true);
    expect(await doc("pharmacyProducts", pharmacyProductId(id))).toMatchObject({
      catalogId: seclo._id,
      formId: "cap",
    });
  });

  it("product.update never turns batches off for a medicine; the rest of the edit applies", async () => {
    const { id } = await addMedicine("Napa", { strength: "500 mg" });
    const result = await push(
      op(
        "product.update",
        {
          id,
          baseVersion: 1,
          changes: { trackBatch: false, name: "Napa 500 Tablet" },
        },
        "manager",
      ),
    );
    expect(result.status, JSON.stringify(result)).toBe("applied");
    expect(await doc("products", id)).toMatchObject({
      trackBatch: true,
      name: "Napa 500 Tablet",
    });
  });

  it("product.delete deletes the pharmacy record with it, so the medicine can be added again", async () => {
    const { id } = await addMedicine("Napa", { strength: "500 mg" });
    const result = await push(op("product.delete", { id, baseVersion: 1 }));
    expect(result.status, JSON.stringify(result)).toBe("applied");
    expect((await doc("products", id))?.deletedAt).toBeTruthy();
    expect(
      (await doc("pharmacyProducts", pharmacyProductId(id)))?.deletedAt,
    ).toBeTruthy();
    // Devices hear of both.
    expect(
      (result as { docs: Array<{ collection: string }> }).docs.map(
        (d) => d.collection,
      ),
    ).toEqual(["products", "pharmacyProducts"]);
  });

  it("the banned override is the owner's alone, stamped and kept for one catalog version", async () => {
    const { id } = await addMedicine("Neoceptin R");
    const version = (await catalogVersion(mongo.db)) as number;
    const forbidden = await online("manager", "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: version, reason: "licence checked" } },
    });
    expect(forbidden).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const ok = await online("owner", "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: version, reason: "licence checked" } },
    });
    expect(ok.ok).toBe(true);
    expect(
      (await doc("pharmacyProducts", pharmacyProductId(id)))?.bannedOk,
    ).toMatchObject({ v: version, reason: "licence checked", by: users.owner });
    // Taking it back is the owner's too.
    expect(
      await online("manager", "medicine.update", {
        id,
        pharmacy: { bannedOk: null },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it("online works out what the device would: overrides, and a product-only edit clears 'to check'", async () => {
    const fexo = await catalogId("Fexo");
    const id = randomUUID();
    const added = await online("cashier", "medicine.quickAdd", {
      id,
      catalogId: fexo._id,
      name: "Fexo 120 mg Tab",
      unit: "tab",
      packs: [{ unit: "strip", base: 10 }],
      mrp: 1000,
      mrpPer: 10,
      aliases: "",
    });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    const edited = await online(
      "manager",
      "medicine.update",
      { id, changes: { lowStockThreshold: 20_000 } },
      (await doc("products", id))?.version as number,
    );
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    expect((await doc("pharmacyProducts", pharmacyProductId(id)))?.review).toBe(
      false,
    );

    const changed = await online("manager", "medicine.update", {
      id,
      pharmacy: { coldChain: true, generic: "Fexofenadine HCl" },
    });
    expect(changed.ok, JSON.stringify(changed)).toBe(true);
    expect(
      (await doc("pharmacyProducts", pharmacyProductId(id)))?.overrides,
    ).toEqual(["generic", "coldChain"]);
  });
});

describe("banned and recalled medicines at the counter", () => {
  it("a banned medicine is refused online, kept and flagged when pushed, sold after the owner's check", async () => {
    const { id } = await addMedicine("Neoceptin R", { opening: "N1" });
    const refused = await onlineSale("cashier", [strip(id)]);
    expect(refused).toMatchObject({ ok: false, code: "BANNED_ITEM" });

    const batchId = opening(id, "N1").batchId;
    const pushed = sale([
      strip(id, {
        priceRef: { batchId, mrp: 1200, mrpPer: 10 },
        batches: [{ batchId, qty: 10_000 }],
        ph: { rx: "unknown", gen: "Ranitidine" },
      }),
    ]);
    const result = await push(op("sale.create", pushed, "cashier"));
    expect(result.status).toBe("applied");
    const stored = await doc("sales", pushed.id);
    expect(stored?.flags).toContain("bannedItem");
    // The register snapshot is kept on the line.
    expect(stored?.items[0].ph).toEqual({ rx: "unknown", gen: "Ranitidine" });

    const version = (await catalogVersion(mongo.db)) as number;
    await online("owner", "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: version, reason: "checked, legal" } },
    });
    expect((await onlineSale("cashier", [strip(id)])).ok).toBe(true);
    // An override for another catalog version does not hold.
    await online("owner", "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: version - 1, reason: "old" } },
    });
    expect(await onlineSale("cashier", [strip(id)])).toMatchObject({
      ok: false,
      code: "BANNED_ITEM",
    });
  });

  it("a recall blocks only the batches it names", async () => {
    const { id } = await addMedicine("Moxacil", { opening: "MX2301" });
    expect(await onlineSale("cashier", [strip(id)])).toMatchObject({
      ok: false,
      code: "RECALLED_BATCH",
    });
    // Another batch of it sells (first expiry first, skipping the recalled one).
    const other = opening(id, "MX9999");
    expect(
      (
        await online("owner", "stock.opening", {
          id: randomUUID(),
          lines: [{ productId: id, ...other }],
        })
      ).ok,
    ).toBe(true);
    const sold = await onlineSale("cashier", [strip(id)]);
    expect(sold.ok, JSON.stringify(sold)).toBe(true);
    const saleDoc = sold.ok
      ? sold.docs.find((d) => d.collection === "sales")?.doc
      : undefined;
    expect(
      (saleDoc as unknown as { items: Array<{ batches: unknown }> }).items[0]
        .batches,
    ).toEqual([expect.objectContaining({ batchId: other.batchId })]);

    // Pushed from a device that did not know yet: kept and flagged.
    const recalledId = opening(id, "MX2301").batchId;
    const pushed = sale([
      strip(id, {
        priceRef: { batchId: recalledId, mrp: 1200, mrpPer: 10 },
        batches: [{ batchId: recalledId, qty: 10_000 }],
      }),
    ]);
    expect((await push(op("sale.create", pushed, "cashier"))).status).toBe(
      "applied",
    );
    expect((await doc("sales", pushed.id))?.flags).toContain("recalledBatch");
  });

  it("an online sale line gets its register snapshot from the server (catalog class, shop's stricter one)", async () => {
    const { id, item } = await addMedicine("Zimax", { opening: "Z1" });
    const sold = await onlineSale("cashier", [strip(id)]);
    expect(sold.ok, JSON.stringify(sold)).toBe(true);
    const saleId = sold.ok
      ? (sold.docs.find((d) => d.collection === "sales")?.doc.id as string)
      : "";
    expect((await doc("sales", saleId))?.items[0].ph).toEqual({
      rx: item.rx,
      gen: item.genericText,
    });
    expect(item.rx).toBe("antibiotic");

    // The shop's own class wins when stricter; its own generic text wins over the catalog's.
    const { id: strict } = await addMedicine("Napa", {
      strength: "500 mg",
      opening: "NS1",
      pharmacy: { rxClass: "psychotropic", generic: "Paracetamol BP" },
    });
    const second = await onlineSale("cashier", [strip(strict)]);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    const secondId = second.ok
      ? (second.docs.find((d) => d.collection === "sales")?.doc.id as string)
      : "";
    expect((await doc("sales", secondId))?.items[0].ph).toEqual({
      rx: "psychotropic",
      gen: "Paracetamol BP",
    });
  });

  it("a malformed register snapshot never refuses a pushed sale", async () => {
    const { id } = await addMedicine("Tufnil", { opening: "T1" });
    const batchId = opening(id, "T1").batchId;
    const pushed = sale([
      strip(id, {
        priceRef: { batchId, mrp: 1200, mrpPer: 10 },
        batches: [{ batchId, qty: 10_000 }],
        ph: { rx: 42, gen: ["x"] },
      }),
    ]);
    expect((await push(op("sale.create", pushed, "cashier"))).status).toBe(
      "applied",
    );
    expect((await doc("sales", pushed.id))?.items[0].ph).toEqual({
      rx: "",
      gen: "",
    });
  });
});

describe("product.rebase", () => {
  it("a strip-unit product becomes a tablet product with its stock × 10; old sale lines keep the old id", async () => {
    const oldId = randomUUID();
    expect(
      (
        await push(
          op("product.create", {
            id: oldId,
            name: "Histacin",
            nameBn: "",
            sku: "HIS-1",
            barcode: "",
            categoryId: null,
            unit: "strip",
            purchasePrice: 3000,
            sellingPrice: 4000,
            lowStockThreshold: 0,
            description: "",
            isActive: true,
            taxId: "",
            openingStock: 50_000,
            openingMovementId: randomUUID(),
          }),
        )
      ).status,
    ).toBe("applied");
    const sold = sale([
      {
        productId: oldId,
        productName: "Histacin",
        productNameBn: "",
        unit: "strip",
        qty: 2000,
        listPrice: 4000,
        unitPrice: 4000,
        unitCost: 0,
        discount: 0,
      },
    ]);
    expect((await push(op("sale.create", sold))).status).toBe("applied");
    const histacin = await catalogId("Histacin");
    const newId = randomUUID();
    const opId = randomUUID();
    const result = await online("manager", "product.rebase", {
      id: opId,
      fromId: oldId,
      newProduct: product(newId, {
        name: "Histacin 4 mg Tab",
        sku: "HIS-1",
        packs: [{ unit: "strip", base: 10 }],
        mrp: 400,
        mrpPer: 10,
      }),
      factor: 10,
      pharmacy: { catalogId: histacin._id },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await doc("products", oldId)).toMatchObject({
      stock: 0,
      replacedBy: newId,
      isActive: false,
      sku: "",
    });
    expect(await doc("products", newId)).toMatchObject({
      unit: "tab",
      stock: 480_000,
      purchasePrice: 300,
      sku: "HIS-1",
      trackBatch: true,
    });
    expect(await doc("stockMovements", `${opId}:out`)).toMatchObject({
      productId: oldId,
      type: "rebase_out",
      qtyDelta: -48_000,
    });
    expect(await doc("stockMovements", `${opId}:in`)).toMatchObject({
      productId: newId,
      type: "rebase_in",
      qtyDelta: 480_000,
    });
    expect((await doc("sales", sold.id))?.items[0].productId).toBe(oldId);
    expect(
      await doc("pharmacyProducts", pharmacyProductId(newId)),
    ).toMatchObject({ catalogId: histacin._id });
    // Once replaced, it is not rebased again.
    expect(
      await online("manager", "product.rebase", {
        id: randomUUID(),
        fromId: oldId,
        newProduct: product(randomUUID()),
        factor: 10,
      }),
    ).toMatchObject({ ok: false, code: "ALREADY_REPLACED" });
  });

  it("refuses a product kept in batches", async () => {
    const { id } = await addMedicine("Flagyl", { opening: "F1" });
    expect(
      await online("owner", "product.rebase", {
        id: randomUUID(),
        fromId: id,
        newProduct: product(randomUUID()),
        factor: 10,
      }),
    ).toMatchObject({ ok: false, code: "HAS_BATCHES" });
  });

  it("without a pharmacy record given, the new product keeps the old one's link (as on the device)", async () => {
    const oldId = randomUUID();
    expect(
      (
        await push(
          op("product.create", {
            ...product(oldId, {
              name: "Alatrol strip",
              unit: "strip",
              packs: undefined,
              mrp: undefined,
              mrpPer: undefined,
              purchasePrice: 2000,
              sellingPrice: 3000,
            }),
            openingStock: 0,
            openingMovementId: randomUUID(),
          }),
        )
      ).status,
    ).toBe("applied");
    const alatrol = await catalogId("Alatrol");
    expect(
      (
        await online("owner", "medicine.update", {
          id: oldId,
          pharmacy: { catalogId: alatrol._id, shelf: "B-2" },
        })
      ).ok,
    ).toBe(true);
    const newId = randomUUID();
    const result = await online("owner", "product.rebase", {
      id: randomUUID(),
      fromId: oldId,
      newProduct: product(newId, { name: "Alatrol 10 mg Tab" }),
      factor: 10,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(
      await doc("pharmacyProducts", pharmacyProductId(newId)),
    ).toMatchObject({ catalogId: alatrol._id, shelf: "B-2", productId: newId });
    expect((await doc("products", newId))?.trackBatch).toBe(true);
  });
});

describe("pull gating and the catalog", () => {
  it("a grocery shop's pull never asks for pharmacy records; a pharmacy's includes them", async () => {
    const grocery = await mongo.seedStore("Grocery");
    await mongo.db
      .collection<{ _id: string }>("stores")
      .updateOne({ _id: grocery }, { $set: { syncSeq: 3 } });
    const asked: string[] = [];
    const listen = (e: {
      commandName: string;
      command: Record<string, unknown>;
    }) => {
      if (e.commandName === "find") asked.push(String(e.command.find));
    };
    mongo.client.on("commandStarted", listen);
    await handlePull(mongo.db, grocery, 0);
    mongo.client.off("commandStarted", listen);
    expect(asked).not.toContain("pharmacyProducts");
    expect(asked).not.toContain("batches");

    const pulled = await handlePull(mongo.db, storeId, 0, 10_000);
    expect(pulled.changes.pharmacyProducts.length).toBeGreaterThan(0);
    for (const d of pulled.changes.pharmacyProducts)
      expect(String(d.id)).toMatch(/:ph$/);
  });

  it("a catalog update never changes a shop's MRP", async () => {
    const { id } = await addMedicine("Monas");
    await buildCatalog(
      mongo.db,
      await readRawDir(FIXTURES),
      {
        ...(await loadOverrides([
          join(process.cwd(), "scripts", "catalog", "overrides.json"),
          join(FIXTURES, "overrides.json"),
        ])),
        items: {
          "dar:FIXTURE-0010-00": {
            packs: [
              {
                label: "3 x 10's",
                base: "tab",
                mrp: 99_900,
                mrpPer: 30,
                source: "operator",
                asOf: "2027-01",
              },
            ],
          },
        },
      },
      { force: true },
    );
    expect(await doc("products", id)).toMatchObject({ mrp: 1200, mrpPer: 10 });
  });
});
