import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allocateLines, withRecalls } from "@/components/pos/batch-allocation";
import { applyServerDocs } from "@/db/local/apply-server";
import { StoreDB } from "@/db/local/db";
import { batchesByProducts } from "@/db/local/queries/batches";
import type { OutboxOp, Product } from "@/db/local/types";
import { KNOWN_ITEMS } from "@/features/pharmacy/catalog/__tests__/fixtures";
import { CATALOG_META, CatalogDB } from "@/features/pharmacy/catalog/db";
import { loadRecalledBatches } from "@/features/pharmacy/ui/counter-recalls";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { pharmacyProductId } from "@/lib/catalog";
import { newId } from "@/lib/ids";
import type { WireDoc } from "@/schemas/sync";
import type { CartLine } from "@/stores/cart";
import { createdRecords, undoLocalEffects } from "@/sync/undo";
import { catalogFactsForCommand } from "../prepare";
import { runCommand } from "../run";

/**
 * Medicines on one device (spec Phase 1C §3): medicine.create / update / quickAdd and
 * product.rebase write the product and its `:ph` record in one operation; a sale keeps each
 * medicine line's register snapshot; banned and recalled medicines at the counter; the overlays
 * and undo that keep unsynced work right. Grocery sales read nothing of the catalog.
 */

const STORE = "store-1";
type Role = "owner" | "manager" | "cashier";

async function catalog(version = 7) {
  const db = new CatalogDB(`med-catalog-${newId()}`);
  await db.items.bulkPut(KNOWN_ITEMS.map(({ t: _t, ...row }) => row) as never);
  await db.meta.put({
    key: CATALOG_META.state,
    value: { version, schema: 1, importedAt: "", items: 0 },
  });
  return db;
}

async function device(role: Role = "owner", withCatalog = true) {
  const db = new StoreDB(`med-${newId()}`);
  const catalogDb = withCatalog
    ? await catalog()
    : new CatalogDB(`empty-${newId()}`);
  return {
    db,
    catalogDb,
    ctx: {
      storeId: STORE,
      actorUserId: `${role}-1`,
      role,
      deviceId: newId(),
      catalogDb,
    },
  };
}
type Device = Awaited<ReturnType<typeof device>>;

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);
const as = (d: Device, role: Role): Device => ({
  ...d,
  ctx: { ...d.ctx, role, actorUserId: `${role}-1` },
});
const lastOp = async (d: Device) =>
  (await d.db.outbox.toArray()).at(-1) as OutboxOp;

/** Napa 500: tablets, a strip of 10, a box of 10 strips; MRP ৳12 a strip. */
const napaProduct = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: "Napa 500 mg Tab",
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 100 },
  ],
  mrp: 1_200,
  mrpPer: 10,
  aliases: "Paracetamol 500 mg Beximco",
  ...extra,
});

const batchId = (productId: string, batchNo: string, expiry: string) =>
  batchIdFor(STORE, productId, batchIdentity({ batchNo, expiry }));

async function addNapa(
  d: Device,
  extra: { product?: object; pharmacy?: object; opening?: object } = {},
) {
  const id = newId();
  await run(d, "medicine.create", {
    product: napaProduct(id, extra.product as never),
    pharmacy: { catalogId: "i-napa", ...extra.pharmacy },
    ...(extra.opening ? { opening: extra.opening } : {}),
  });
  return id;
}

const tabLine = (productId: string, qty: number, extra = {}) => ({
  productId,
  productName: "Napa 500 mg Tab",
  unit: "tab",
  qty,
  factor: 1,
  listPrice: 120,
  unitPrice: 120,
  ...extra,
});

async function sell(d: Device, lines: unknown[]) {
  const id = newId();
  await run(d, "sale.create", { id, lines, tendered: 100_000_000 });
  return id;
}

async function refuse(d: Device, op: OutboxOp) {
  await d.db.transaction("rw", d.db.tables, async () => {
    await d.db.outbox.update(op.seq as number, { status: "failed" });
    await undoLocalEffects(d.db, op);
    for (const { collection, id } of createdRecords(op))
      await d.db.table(collection).delete(id);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("medicine.create: the product and its pharmacy record in one operation", () => {
  it("writes both, batches on, the selling price from the MRP; one op names both ids", async () => {
    const d = await device();
    const id = await addNapa(d, { product: { trackBatch: false } });
    const product = await d.db.products.get(id);
    expect(product).toMatchObject({
      trackBatch: true,
      sellingPrice: 120,
      aliases: "Paracetamol 500 mg Beximco",
    });
    expect(product?.sku).not.toBe("");
    expect(
      await d.db.pharmacyProducts.get(pharmacyProductId(id)),
    ).toMatchObject({
      productId: id,
      catalogId: "i-napa",
      overrides: [],
      version: 1,
    });
    const op = await lastOp(d);
    expect(op.type).toBe("medicine.create");
    expect(op.entityIds).toEqual([id, `${id}:ph`]);
    expect(op.payload).toMatchObject({
      product: { id, trackBatch: true, sellingPrice: 120 },
      pharmacy: { catalogId: "i-napa" },
    });
  });

  it("with stock on the shelf: one opening batch and the movement <id>:m0", async () => {
    const d = await device();
    const productId = newId();
    const bId = batchId(productId, "B1", "2028-01-31");
    await run(d, "medicine.create", {
      product: napaProduct(productId, { purchasePrice: 90 }),
      pharmacy: { catalogId: "i-napa" },
      opening: {
        unit: "strip",
        factor: 10,
        qty: 5_000,
        batchId: bId,
        batchNo: "B1",
        expiry: "2028-01-31",
      },
    });
    expect((await d.db.products.get(productId))?.stock).toBe(50_000);
    expect(await d.db.batches.get(bId)).toMatchObject({
      qty: 50_000,
      costTotal: 4_500,
      batchNo: "B1",
    });
    expect(await d.db.stockMovements.get(`${productId}:m0`)).toMatchObject({
      type: "opening",
      qtyDelta: 50_000,
      batchId: bId,
    });
    expect((await lastOp(d)).entityIds).toEqual([
      productId,
      `${productId}:ph`,
      bId,
    ]);
    // A batch id that is not its batch no. and expiry's is refused.
    await expect(
      run(d, "medicine.create", {
        product: napaProduct(newId(), { packs: [{ unit: "strip", base: 14 }] }),
        pharmacy: { catalogId: "i-napa" },
        opening: { qty: 1_000, batchId: bId, expiry: "2028-01-31" },
      }),
    ).rejects.toThrow("CONFLICT:invalidBatch");
  });

  it("the duplicate rule: the same catalog medicine and strip size is refused, another strip size is a second product", async () => {
    const d = await device();
    await addNapa(d);
    await expect(addNapa(d)).rejects.toThrow("CONFLICT:DUPLICATE_MEDICINE");
    const second = await addNapa(d, {
      product: { packs: [{ unit: "strip", base: 12 }], mrpPer: 12 },
    });
    expect(await d.db.products.get(second)).toBeTruthy();
    // A custom medicine (not in the catalog) is never a duplicate.
    await addNapa(d, { pharmacy: { catalogId: null, generic: "Herbal" } });
    await addNapa(d, { pharmacy: { catalogId: null, generic: "Herbal" } });
  });

  it("a class only stricter than the catalog's", async () => {
    const d = await device();
    // Zimax is an antibiotic in the catalog.
    await expect(
      run(d, "medicine.create", {
        product: napaProduct(newId(), { name: "Zimax 500 Tab" }),
        pharmacy: { catalogId: "i-zimax", rxClass: "otc" },
      }),
    ).rejects.toThrow("CONFLICT:RX_TOO_LOOSE");
    await run(d, "medicine.create", {
      product: napaProduct(newId(), { name: "Zimax 500 Tab" }),
      pharmacy: { catalogId: "i-zimax", rxClass: "psychotropic" },
    });
    // Without a downloaded catalog the server checks it instead.
    const offline = await device("owner", false);
    const looser = newId();
    await run(offline, "medicine.create", {
      product: napaProduct(looser, { name: "Zimax 500 Tab" }),
      pharmacy: { catalogId: "i-zimax", rxClass: "otc" },
    });
    // Once the catalog is on the device, an edit that leaves the class and the link alone (the
    // rack) is never refused for the class saved before (as on the server); changing it is.
    const later = { ...d, db: offline.db };
    await run(later, "medicine.update", {
      id: looser,
      pharmacy: { shelf: "B-2" },
    });
    expect(
      (await later.db.pharmacyProducts.get(pharmacyProductId(looser)))?.shelf,
    ).toBe("B-2");
    await expect(
      run(later, "medicine.update", {
        id: looser,
        pharmacy: { rxClass: "rx" },
      }),
    ).rejects.toThrow("CONFLICT:RX_TOO_LOOSE");
  });
});

describe("medicine.quickAdd: a cashier adds a catalog medicine at the counter", () => {
  it("is marked for review, its stock uncounted; a sale may take it below zero", async () => {
    const d = await device("cashier");
    const id = newId();
    await run(d, "medicine.quickAdd", {
      id,
      catalogId: "i-napa",
      name: "Napa 500 mg Tab",
      unit: "tab",
      packs: [{ unit: "strip", base: 10 }],
      mrp: 1_200,
      mrpPer: 10,
    });
    expect(await d.db.products.get(id)).toMatchObject({
      trackBatch: true,
      stockStatus: "uncounted",
      purchasePrice: 0,
      sellingPrice: 120,
      stock: 0,
    });
    expect(await d.db.pharmacyProducts.get(`${id}:ph`)).toMatchObject({
      review: true,
      catalogId: "i-napa",
    });
    expect((await lastOp(d)).entityIds).toEqual([id, `${id}:ph`]);
    await sell(d, [tabLine(id, 4_000)]);
    expect((await d.db.products.get(id))?.stock).toBe(-4_000);
  });

  it("sold below zero, the first purchase counts its stock and the pool is netted from the new batch (1B)", async () => {
    const cashier = await device("cashier");
    const id = newId();
    await run(cashier, "medicine.quickAdd", {
      id,
      catalogId: "i-napa",
      name: "Napa 500 mg Tab",
      unit: "tab",
      packs: [{ unit: "strip", base: 10 }],
      mrp: 1_200,
      mrpPer: 10,
    });
    await sell(cashier, [tabLine(id, 4_000)]);

    // The first stock entry: 2 strips bought. The product's stock is counted from now on; the
    // 4 tablets sold earlier are still the pool's (−4).
    const owner = as(cashier, "owner");
    await run(owner, "purchase.create", {
      id: newId(),
      supplierId: null,
      date: "2026-12-01",
      lines: [
        {
          productId: id,
          productName: "Napa 500 mg Tab",
          unit: "strip",
          factor: 10,
          qty: 2_000,
          unitCost: 1_000,
          batchNo: "NP-01",
          expiry: "2027-06-30",
          mrp: 1_200,
          mrpPer: 10,
        },
      ],
      paid: 2_000,
    });
    const bid = batchId(id, "NP-01", "2027-06-30");
    expect(await owner.db.products.get(id)).toMatchObject({
      stock: 16_000,
      stockStatus: "tracked",
    });
    expect((await owner.db.batches.get(bid))?.qty).toBe(20_000);

    // "Sold earlier — reconcile": a transfer from the new batch into the pool nets it to zero.
    await run(owner, "batch.transfer", {
      id: newId(),
      productId: id,
      fromBatchId: bid,
      toBatchId: null,
      qty: 4_000,
    });
    expect((await owner.db.batches.get(bid))?.qty).toBe(16_000);
    expect((await owner.db.products.get(id))?.stock).toBe(16_000);
  });

  it("allows 50 a day per person", async () => {
    const d = await device("cashier");
    const now = new Date().toISOString();
    await d.db.pharmacyProducts.bulkAdd(
      Array.from({ length: 50 }, (_, i) => ({
        id: `x${i}:ph`,
        productId: `x${i}`,
        catalogId: `c${i}`,
        overrides: [],
        review: false,
        quickAdd: true,
        storeId: STORE,
        createdAt: now,
        updatedAt: now,
        createdBy: "cashier-1",
        deviceId: "d",
        version: 1,
      })),
    );
    await expect(
      run(d, "medicine.quickAdd", {
        id: newId(),
        catalogId: "i-ace",
        name: "Ace 500 mg Tab",
        unit: "tab",
        mrp: 100,
        mrpPer: 1,
      }),
    ).rejects.toThrow("CONFLICT:RATE_LIMITED");
    // Another person is not held back.
    await run(as(d, "manager"), "medicine.quickAdd", {
      id: newId(),
      catalogId: "i-ace",
      name: "Ace 500 mg Tab",
      unit: "tab",
      mrp: 100,
      mrpPer: 1,
    });
  });
});

describe("medicine.update", () => {
  it("a manager's edit clears the review mark and notes what the shop overrides", async () => {
    const d = await device("cashier");
    const id = newId();
    await run(d, "medicine.quickAdd", {
      id,
      catalogId: "i-napa",
      name: "Napa 500 mg Tab",
      unit: "tab",
      mrp: 120,
      mrpPer: 1,
    });
    const m = as(d, "manager");
    await run(m, "medicine.update", {
      id,
      changes: { purchasePrice: 80 },
      pharmacy: { shelf: "A3", strength: "500mg" },
    });
    expect(await d.db.pharmacyProducts.get(`${id}:ph`)).toMatchObject({
      review: false,
      shelf: "A3",
      overrides: ["strength"],
      version: 2,
    });
    expect((await d.db.products.get(id))?.purchasePrice).toBe(80);
    expect((await lastOp(d)).payload).toMatchObject({
      id,
      changes: { purchasePrice: 80 },
      pharmacy: { shelf: "A3", review: false },
      baseVersion: 1,
      phBaseVersion: 1,
    });
  });

  it("links a product to the catalog: creates its record (phBaseVersion 0) and turns batches on", async () => {
    const d = await device();
    const id = newId();
    await run(d, "product.create", {
      id,
      name: "Napa",
      unit: "tab",
      purchasePrice: 100,
      sellingPrice: 120,
      openingStock: 0,
      openingMovementId: newId(),
    });
    await run(d, "medicine.update", {
      id,
      pharmacy: { catalogId: "i-napa" },
    });
    expect((await d.db.products.get(id))?.trackBatch).toBe(true);
    expect(await d.db.pharmacyProducts.get(`${id}:ph`)).toMatchObject({
      catalogId: "i-napa",
      version: 1,
    });
    const op = await lastOp(d);
    expect(op.payload).toMatchObject({
      phBaseVersion: 0,
      changes: { trackBatch: true },
    });
    expect(createdRecords(op)).toEqual([
      { collection: "pharmacyProducts", id: `${id}:ph` },
    ]);
  });

  it("product.update never turns batches off for a medicine (its counter rules go by them); other edits apply", async () => {
    const d = await device();
    const id = newId();
    await run(d, "medicine.create", {
      product: napaProduct(id, { name: "Oldcure 10 Tab" }),
      pharmacy: { catalogId: "i-banned" },
    });
    await run(as(d, "manager"), "product.update", {
      id,
      changes: { trackBatch: false, name: "Oldcure 10 mg Tab" },
    });
    expect(await d.db.products.get(id)).toMatchObject({
      trackBatch: true,
      name: "Oldcure 10 mg Tab",
    });
    const op = await lastOp(d);
    expect((op.payload as { changes: object }).changes).not.toHaveProperty(
      "trackBatch",
    );
    // So the banned rule still holds at the counter.
    await expect(sell(d, [tabLine(id, 1_000)])).rejects.toThrow(
      "CONFLICT:BANNED_ITEM",
    );
    // A product without a pharmacy record still turns batches off.
    const plain = newId();
    await run(d, "product.create", {
      id: plain,
      name: "Soap",
      sellingPrice: 100,
      purchasePrice: 50,
      openingStock: 0,
      openingMovementId: newId(),
      trackBatch: true,
    });
    await run(d, "product.update", {
      id: plain,
      changes: { trackBatch: false },
    });
    expect((await d.db.products.get(plain))?.trackBatch).toBe(false);
  });

  it("'checked, legal' on a banned medicine is the owner's, stamped with who and when", async () => {
    const d = await device("manager");
    const id = await addNapa(d);
    await expect(
      run(d, "medicine.update", {
        id,
        pharmacy: { bannedOk: { v: 7, reason: "DGDA letter 12" } },
      }),
    ).rejects.toThrow("settings.manage");
    await run(as(d, "owner"), "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: 7, reason: "DGDA letter 12" } },
    });
    expect(
      (await d.db.pharmacyProducts.get(`${id}:ph`))?.bannedOk,
    ).toMatchObject({ v: 7, reason: "DGDA letter 12", by: "owner-1" });
  });
});

describe("selling medicines", () => {
  it("each medicine line keeps its class and generic; grocery lines get nothing", async () => {
    const d = await device();
    const napa = await addNapa(d);
    const zimax = newId();
    await run(d, "medicine.create", {
      product: napaProduct(zimax, { name: "Zimax 500 Tab" }),
      pharmacy: { catalogId: "i-zimax" },
    });
    const custom = await addNapa(d, {
      pharmacy: { catalogId: null, generic: "Herbal mix", rxClass: "rx" },
    });
    const milk = newId();
    await run(d, "product.create", {
      id: milk,
      name: "Milk",
      sellingPrice: 5_000,
      purchasePrice: 4_000,
      openingStock: 10_000,
      openingMovementId: newId(),
    });
    const saleId = await sell(d, [
      tabLine(napa, 1_000),
      tabLine(zimax, 1_000),
      tabLine(custom, 1_000),
      {
        productId: milk,
        productName: "Milk",
        unit: "pcs",
        qty: 1_000,
        listPrice: 5_000,
        unitPrice: 5_000,
      },
    ]);
    const items = await d.db.saleItems
      .where("saleId")
      .equals(saleId)
      .sortBy("id");
    expect(items.map((i) => i.ph)).toEqual([
      { rx: "otc", gen: "Paracetamol" },
      { rx: "antibiotic", gen: "Azithromycin" },
      { rx: "rx", gen: "Herbal mix" },
      undefined,
    ]);
    const op = await lastOp(d);
    expect(
      (op.payload as { lines: Array<{ ph?: unknown }> }).lines[1].ph,
    ).toEqual({ rx: "antibiotic", gen: "Azithromycin" });
  });

  it("a grocery sale reads nothing of the catalog, before its transaction or in it", async () => {
    const d = await device();
    expect(
      await catalogFactsForCommand(d.db, d.ctx, "sale.create", {
        lines: [{ productId: "milk" }],
      }),
    ).toBeUndefined();
    expect(
      await catalogFactsForCommand(d.db, d.ctx, "product.create", {}),
    ).toBeUndefined();

    // A whole grocery sale through runCommand: pharmacyProducts and the catalog are never read.
    const milk = newId();
    await run(d, "product.create", {
      id: milk,
      name: "Milk",
      sellingPrice: 5_000,
      purchasePrice: 4_000,
      openingStock: 10_000,
      openingMovementId: newId(),
    });
    const phReads = vi.spyOn(d.db.pharmacyProducts, "bulkGet");
    const phGets = vi.spyOn(d.db.pharmacyProducts, "get");
    const catalogReads = vi.spyOn(d.catalogDb.items, "bulkGet");
    await sell(d, [
      {
        productId: milk,
        productName: "Milk",
        unit: "pcs",
        qty: 1_000,
        listPrice: 5_000,
        unitPrice: 5_000,
      },
    ]);
    expect(phReads).not.toHaveBeenCalled();
    expect(phGets).not.toHaveBeenCalled();
    expect(catalogReads).not.toHaveBeenCalled();
    expect((await d.db.products.get(milk))?.stock).toBe(9_000);
  });

  it("the first medicine sale is run again with its catalog facts; later sales read them first", async () => {
    const d = await device();
    const id = newId();
    await run(d, "medicine.create", {
      product: napaProduct(id, { name: "Oldcure 10 Tab" }),
      pharmacy: { catalogId: "i-banned" },
    });
    // Not yet known to sell medicines: nothing read up front, but the banned rule still holds.
    expect(
      await catalogFactsForCommand(d.db, d.ctx, "sale.create", {
        lines: [{ productId: id }],
      }),
    ).toBeUndefined();
    await expect(sell(d, [tabLine(id, 1_000)])).rejects.toThrow(
      "CONFLICT:BANNED_ITEM",
    );
    expect(await d.db.saleItems.count()).toBe(0);
    expect(
      (await d.db.outbox.toArray()).filter((o) => o.type === "sale.create"),
    ).toHaveLength(0);
    // From now on its sales read the facts before the transaction.
    const facts = await catalogFactsForCommand(d.db, d.ctx, "sale.create", {
      lines: [{ productId: id }],
    });
    expect(facts?.items.get("i-banned")).toBeTruthy();
  });

  it("a banned medicine is not sold, unless the owner checked it for this catalog version", async () => {
    const d = await device();
    const id = newId();
    await run(d, "medicine.create", {
      product: napaProduct(id, { name: "Oldcure 10 Tab" }),
      pharmacy: { catalogId: "i-banned" },
    });
    await expect(sell(d, [tabLine(id, 1_000)])).rejects.toThrow(
      "CONFLICT:BANNED_ITEM",
    );
    expect((await d.db.products.get(id))?.stock).toBe(0);
    // An override from an older catalog version does not hold.
    await run(d, "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: 6, reason: "old" } },
    });
    await expect(sell(d, [tabLine(id, 1_000)])).rejects.toThrow(
      "CONFLICT:BANNED_ITEM",
    );
    await run(d, "medicine.update", {
      id,
      pharmacy: { bannedOk: { v: 7, reason: "checked with DGDA" } },
    });
    await sell(d, [tabLine(id, 1_000)]);
  });

  it("a recall blocks only the batches it names: first expiry first skips them, naming one is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T06:00:00Z"));
    const d = await device();
    const id = newId();
    const recalled = batchId(id, "BX-2307A", "2027-06-30");
    await run(d, "medicine.create", {
      product: napaProduct(id, { name: "Recallo 250 Tab" }),
      pharmacy: { catalogId: "i-recall" },
      opening: {
        qty: 10_000,
        batchId: recalled,
        batchNo: "BX-2307A",
        expiry: "2027-06-30",
      },
    });
    const good = batchId(id, "OK1", "2028-06-30");
    await run(d, "stock.opening", {
      id: newId(),
      lines: [
        {
          productId: id,
          qty: 10_000,
          batchId: good,
          batchNo: "OK1",
          expiry: "2028-06-30",
        },
      ],
    });
    const saleId = await sell(d, [tabLine(id, 3_000)]);
    const [item] = await d.db.saleItems
      .where("saleId")
      .equals(saleId)
      .toArray();
    expect(item.batches).toMatchObject([{ batchId: good, qty: 3_000 }]);
    await expect(
      sell(d, [
        tabLine(id, 1_000, { batches: [{ batchId: recalled, qty: 1_000 }] }),
      ]),
    ).rejects.toThrow("CONFLICT:RECALLED_BATCH");
  });

  it("the counter's allocation skips a recalled batch as the command does, so the sale it sends goes through", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T06:00:00Z"));
    const d = await device();
    const id = newId();
    // The recalled batch expires first: plain first-expiry-first would pick it.
    const recalled = batchId(id, "BX-2307A", "2027-03-31");
    await run(d, "medicine.create", {
      product: napaProduct(id, { name: "Recallo 250 Tab" }),
      pharmacy: { catalogId: "i-recall" },
      opening: {
        qty: 10_000,
        batchId: recalled,
        batchNo: "BX-2307A",
        expiry: "2027-03-31",
      },
    });
    const good = batchId(id, "OK1", "2027-09-30");
    await run(d, "stock.opening", {
      id: newId(),
      lines: [
        {
          productId: id,
          qty: 10_000,
          batchId: good,
          batchNo: "OK1",
          expiry: "2027-09-30",
        },
      ],
    });
    const recalls = await loadRecalledBatches([id], "offline", {
      db: d.db,
      catalogDb: d.catalogDb,
    });
    const product = (await d.db.products.get(id)) as Product;
    const batches = await batchesByProducts(d.db, [id]);
    const line = {
      key: "k1",
      productId: id,
      qty: 1_000,
      factor: 1,
      trackBatch: true,
    } as unknown as CartLine;
    const [result] = allocateLines(
      [line],
      new Map([[id, product]]),
      batches,
      "2026-12-11",
      true,
      recalls,
    );
    expect(result.allocation.blocked).toBeUndefined();
    expect(result.allocation.batches).toMatchObject([
      { batchId: good, qty: 1_000 },
    ]);
    // The picker sees the recalled batch as set aside (it cannot be pinned).
    expect(
      withRecalls(batches, recalls)
        .get(id)
        ?.find((b) => b.id === recalled)?.status,
    ).toBe("quarantined");
    // And the sale the counter sends with those batches is taken.
    const saleId = await sell(d, [
      tabLine(id, 1_000, { batches: result.allocation.batches }),
    ]);
    expect(
      (await d.db.saleItems.where("saleId").equals(saleId).first())?.batches,
    ).toMatchObject([{ batchId: good, qty: 1_000 }]);
  });

  it("a box line with stock only in another box size is refused as BOX_SIZE", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T06:00:00Z"));
    const d = await device();
    const id = newId();
    // The box is 3 strips of 10 now; the stock on the shelf came in boxes of 5 × 10.
    await run(d, "medicine.create", {
      product: napaProduct(id, {
        packs: [
          { unit: "strip", base: 10 },
          { unit: "box", base: 30 },
        ],
      }),
      pharmacy: { catalogId: null },
      opening: {
        qty: 100_000,
        batchId: batchId(id, "B5", "2028-01-31"),
        batchNo: "B5",
        expiry: "2028-01-31",
        boxBase: 50,
      },
    });
    await expect(
      sell(d, [
        tabLine(id, 1_000, {
          unit: "box",
          factor: 30,
          listPrice: 3_600,
          unitPrice: 3_600,
        }),
      ]),
    ).rejects.toThrow("CONFLICT:BOX_SIZE");
    // Strips are sold from it as usual.
    await sell(d, [
      tabLine(id, 1_000, {
        unit: "strip",
        factor: 10,
        listPrice: 1_200,
        unitPrice: 1_200,
      }),
    ]);
  });
});

describe("product.rebase: a product moves to a new base unit", () => {
  async function stripProduct(d: Device) {
    const id = newId();
    await run(d, "product.create", {
      id,
      name: "Seclo 20",
      unit: "strip",
      purchasePrice: 5_000,
      sellingPrice: 6_000,
      openingStock: 5_000,
      openingMovementId: newId(),
    });
    return id;
  }

  it("moves stock × factor at cost ÷ factor; the old product is hidden and keeps its sale lines", async () => {
    const d = await device();
    const old = await stripProduct(d);
    const saleId = await sell(d, [
      {
        productId: old,
        productName: "Seclo 20",
        unit: "strip",
        qty: 1_000,
        listPrice: 6_000,
        unitPrice: 6_000,
      },
    ]);
    const opId = newId();
    const next = newId();
    await run(d, "product.rebase", {
      id: opId,
      fromId: old,
      factor: 10,
      newProduct: {
        id: next,
        name: "Seclo 20 mg Cap",
        unit: "cap",
        packs: [{ unit: "strip", base: 10 }],
        mrp: 6_000,
        mrpPer: 10,
        purchasePrice: 1,
      },
      pharmacy: { catalogId: "i-seclo20" },
    });
    expect(await d.db.products.get(old)).toMatchObject({
      stock: 0,
      replacedBy: next,
      isActive: false,
    });
    expect(await d.db.products.get(next)).toMatchObject({
      stock: 40_000,
      purchasePrice: 500,
      trackBatch: true,
    });
    expect(await d.db.stockMovements.get(`${opId}:out`)).toMatchObject({
      type: "rebase_out",
      productId: old,
      qtyDelta: -4_000,
    });
    expect(await d.db.stockMovements.get(`${opId}:in`)).toMatchObject({
      type: "rebase_in",
      productId: next,
      qtyDelta: 40_000,
    });
    expect(await d.db.pharmacyProducts.get(`${next}:ph`)).toMatchObject({
      catalogId: "i-seclo20",
    });
    const [line] = await d.db.saleItems
      .where("saleId")
      .equals(saleId)
      .toArray();
    expect(line.productId).toBe(old);
    const op = await lastOp(d);
    expect(op.entityIds).toEqual([opId, old, next, `${next}:ph`]);
    expect(op.payload).toMatchObject({ qty: 4_000 });
    await expect(
      run(d, "product.rebase", {
        id: newId(),
        fromId: old,
        factor: 10,
        newProduct: { id: newId(), name: "x", unit: "cap", sellingPrice: 1 },
      }),
    ).rejects.toThrow("CONFLICT:ALREADY_REPLACED");
  });

  it("refuses a product that has batches", async () => {
    const d = await device();
    const napa = newId();
    await run(d, "medicine.create", {
      product: napaProduct(napa),
      pharmacy: { catalogId: "i-napa" },
      opening: {
        qty: 1_000,
        batchId: batchId(napa, "Q", "2028-01-31"),
        batchNo: "Q",
        expiry: "2028-01-31",
      },
    });
    await expect(
      run(d, "product.rebase", {
        id: newId(),
        fromId: napa,
        factor: 10,
        newProduct: { id: newId(), name: "x", unit: "tab", sellingPrice: 1 },
      }),
    ).rejects.toThrow("CONFLICT:HAS_BATCHES");
  });

  it("with nothing in stock it still writes both movements (as the server does), and a linked product's record moves on without the owner's check", async () => {
    const d = await device();
    const old = newId();
    await run(d, "product.create", {
      id: old,
      name: "Seclo 20",
      unit: "strip",
      purchasePrice: 5_000,
      sellingPrice: 6_000,
      openingStock: 0,
      openingMovementId: newId(),
    });
    await run(d, "medicine.update", {
      id: old,
      pharmacy: {
        catalogId: "i-seclo20",
        shelf: "C-1",
        bannedOk: { v: 7, reason: "checked" },
      },
    });
    const opId = newId();
    const next = newId();
    await run(d, "product.rebase", {
      id: opId,
      fromId: old,
      factor: 10,
      newProduct: {
        id: next,
        name: "Seclo cap",
        unit: "cap",
        sellingPrice: 600,
      },
    });
    expect(await d.db.stockMovements.get(`${opId}:out`)).toMatchObject({
      qtyDelta: 0,
    });
    expect(await d.db.stockMovements.get(`${opId}:in`)).toMatchObject({
      qtyDelta: 0,
    });
    const moved = await d.db.pharmacyProducts.get(`${next}:ph`);
    expect(moved).toMatchObject({ catalogId: "i-seclo20", shelf: "C-1" });
    expect(moved?.bannedOk).toBeUndefined();
    const payload = (await lastOp(d)).payload as { pharmacy?: object };
    expect(payload.pharmacy).toMatchObject({ catalogId: "i-seclo20" });
    expect(payload.pharmacy).not.toHaveProperty("bannedOk");
  });

  it("refused by the server: the old product is itself again, the new one and its stock are gone", async () => {
    const d = await device();
    const old = await stripProduct(d);
    const next = newId();
    await run(d, "product.rebase", {
      id: newId(),
      fromId: old,
      factor: 10,
      newProduct: {
        id: next,
        name: "Seclo cap",
        unit: "cap",
        sellingPrice: 600,
      },
      pharmacy: { catalogId: "i-seclo20" },
    });
    await refuse(d, await lastOp(d));
    expect(await d.db.products.get(old)).toMatchObject({
      stock: 5_000,
      replacedBy: null,
      isActive: true,
    });
    expect(await d.db.products.get(next)).toBeUndefined();
    expect(await d.db.pharmacyProducts.get(`${next}:ph`)).toBeUndefined();
    expect(
      await d.db.stockMovements.where("productId").equals(old).count(),
    ).toBe(1);
  });
});

describe("unsynced medicine work survives a download", () => {
  const wire = (doc: Record<string, unknown>) =>
    ({ syncSeq: 100, version: 1, ...doc }) as unknown as WireDoc;

  it("an unsynced medicine edit stays on the product and on its pharmacy record", async () => {
    const d = await device();
    const id = await addNapa(d);
    await d.db.outbox.toCollection().modify({ status: "synced" });
    await run(d, "medicine.update", {
      id,
      changes: { purchasePrice: 77 },
      pharmacy: { shelf: "B2" },
    });
    const product = await d.db.products.get(id);
    const ph = await d.db.pharmacyProducts.get(`${id}:ph`);
    await d.db.transaction("rw", d.db.tables, async () => {
      await applyServerDocs(d.db, "products", [
        wire({ ...product, purchasePrice: 90, shelf: undefined }),
      ]);
      await applyServerDocs(d.db, "pharmacyProducts", [
        wire({ ...ph, shelf: "Z9" }),
      ]);
    });
    expect((await d.db.products.get(id))?.purchasePrice).toBe(77);
    expect((await d.db.pharmacyProducts.get(`${id}:ph`))?.shelf).toBe("B2");
  });

  it("an unsynced rebase keeps the old product hidden and empty", async () => {
    const d = await device();
    const old = newId();
    await run(d, "product.create", {
      id: old,
      name: "Seclo",
      unit: "strip",
      purchasePrice: 5_000,
      sellingPrice: 6_000,
      openingStock: 2_000,
      openingMovementId: newId(),
    });
    await d.db.outbox.toCollection().modify({ status: "synced" });
    const next = newId();
    await run(d, "product.rebase", {
      id: newId(),
      fromId: old,
      factor: 10,
      newProduct: {
        id: next,
        name: "Seclo cap",
        unit: "cap",
        sellingPrice: 600,
      },
    });
    await d.db.transaction("rw", d.db.tables, async () => {
      await applyServerDocs(d.db, "products", [
        wire({
          id: old,
          name: "Seclo",
          unit: "strip",
          stock: 2_000,
          isActive: true,
          storeId: STORE,
        }),
      ]);
    });
    expect(await d.db.products.get(old)).toMatchObject({
      stock: 0,
      replacedBy: next,
      isActive: false,
    });
  });

  it("a refused medicine.create takes the product, its record, its batch and stock away", async () => {
    const d = await device();
    const id = newId();
    const bId = batchId(id, "R1", "2028-01-31");
    await run(d, "medicine.create", {
      product: napaProduct(id),
      pharmacy: { catalogId: "i-napa" },
      opening: {
        qty: 2_000,
        batchId: bId,
        batchNo: "R1",
        expiry: "2028-01-31",
      },
    });
    await refuse(d, await lastOp(d));
    expect(await d.db.products.get(id)).toBeUndefined();
    expect(await d.db.pharmacyProducts.get(`${id}:ph`)).toBeUndefined();
    expect(await d.db.batches.get(bId)).toBeUndefined();
    expect(await d.db.stockMovements.get(`${id}:m0`)).toBeUndefined();
  });
});
