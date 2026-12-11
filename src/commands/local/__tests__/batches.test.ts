import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyServerDocs } from "@/db/local/apply-server";
import { StoreDB } from "@/db/local/db";
import type { Batch, OutboxOp } from "@/db/local/types";
import {
  avgCost,
  batchIdentity,
  batchIdFor,
  quarantineBatchId,
} from "@/lib/batches";
import { newId } from "@/lib/ids";
import { formatPackQty, levelsOf } from "@/lib/packs";
import type { WireDoc } from "@/schemas/sync";
import { undoLocalEffects } from "@/sync/undo";
import { runCommand } from "../run";

/**
 * Batches on one device, no server (plan §6, §7, §9; spec Phase 1B §4 and §6): purchases, opening
 * stock, sales allocated first expiry first, cancellations and returns per batch, transfers and
 * merges, the overlays that keep unsynced work on screen, and undo when the server refuses.
 * Grocery behaviour is checked alongside: no batch, no cost, nothing new on its records.
 */

const STORE = "store-1";
const ctx = (deviceId: string, role: "owner" | "manager" | "cashier") => ({
  storeId: STORE,
  actorUserId: `${role}-1`,
  role,
  deviceId,
});

async function device(role: "owner" | "manager" | "cashier" = "owner") {
  const db = new StoreDB(`batches-${newId()}`);
  return { db, ctx: ctx(newId(), role) };
}
type Device = Awaited<ReturnType<typeof device>>;

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);

/** Product B: a box of 3 strips of 10 tablets, box MRP ৳455 (plan §7.2). */
async function productB(d: Device, extra: Record<string, unknown> = {}) {
  const id = newId();
  await run(d, "product.create", {
    id,
    name: "Product B",
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    mrp: 45_500,
    mrpPer: 30,
    purchasePrice: 1_000,
    sellingPrice: 1,
    trackBatch: true,
    openingStock: 0,
    openingMovementId: newId(),
    ...extra,
  });
  return id;
}

async function grocery(d: Device) {
  const id = newId();
  await run(d, "product.create", {
    id,
    name: "Milk",
    sellingPrice: 5_000,
    purchasePrice: 4_000,
    openingStock: 10_000,
    openingMovementId: newId(),
  });
  return id;
}

async function supplier(d: Device) {
  const id = newId();
  await run(d, "supplier.create", { id, name: "Square" });
  return id;
}

/** The §7.2 invoice: 10 boxes at TP ৳382.50, 1 box free, 2% off, batch BX-2307A, expiry 07/27. */
async function buyBX(d: Device, productId: string, supplierId: string | null) {
  const id = newId();
  await run(d, "purchase.create", {
    id,
    supplierId,
    date: "2026-12-01",
    lines: [
      {
        productId,
        productName: "Product B",
        unit: "box",
        factor: 30,
        qty: 10_000,
        freeQty: 1_000,
        unitCost: 38_250,
        discount: 7_650,
        batchNo: "BX-2307A",
        expiry: "2027-07-31",
        mrp: 45_500,
        mrpPer: 30,
      },
    ],
    // With no supplier to owe, it is paid in full.
    paid: supplierId ? 0 : 10_000_000,
  });
  return id;
}

const bxId = (productId: string) =>
  batchIdFor(
    STORE,
    productId,
    batchIdentity({ batchNo: "BX-2307A", expiry: "2027-07-31" }),
  );

/** Opening stock into named batches (no batch no.: the expiry month is the identity). */
async function opening(
  d: Device,
  productId: string,
  rows: Array<{ batchNo?: string; expiry: string; tabs: number }>,
) {
  const id = newId();
  await run(d, "stock.opening", {
    id,
    lines: rows.map((r) => ({
      productId,
      productName: "Product B",
      unit: "tab",
      factor: 1,
      qty: r.tabs * 1000,
      batchNo: r.batchNo ?? "",
      expiry: r.expiry,
      unitCost: 1_000,
    })),
  });
  return id;
}

const idOf = (productId: string, batchNo: string, expiry: string) =>
  batchIdFor(STORE, productId, batchIdentity({ batchNo, expiry }));

const sLine = (
  productId: string,
  unit: "tab" | "strip" | "box",
  qty: number,
  extra: Record<string, unknown> = {},
) => {
  const factor = unit === "box" ? 30 : unit === "strip" ? 10 : 1;
  const price = Math.floor((45_500 * factor) / 30);
  return {
    productId,
    productName: "Product B",
    unit,
    qty,
    factor,
    listPrice: price,
    unitPrice: price,
    unitCost: 0,
    discount: 0,
    ...extra,
  };
};

async function sell(d: Device, lines: unknown[]) {
  const id = newId();
  await run(d, "sale.create", { id, lines, tendered: 100_000_000 });
  return id;
}

const batch = async (d: Device, id: string) =>
  (await d.db.batches.get(id)) as Batch;
const stock = async (d: Device, id: string) =>
  (await d.db.products.get(id))?.stock;
const lastOp = async (d: Device) =>
  (await d.db.outbox.toArray()).at(-1) as OutboxOp;

/** Undoes an operation as a refusal from the server does. */
async function refuse(d: Device, op: OutboxOp) {
  await d.db.transaction("rw", d.db.tables, async () => {
    await d.db.outbox.update(op.seq as number, { status: "failed" });
    await undoLocalEffects(d.db, op);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

/** The shop's clock (Dhaka): batch rules read "today" from it. */
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};

describe("a pharmacy purchase (plan §7.2)", () => {
  it("brings 10 + 1 boxes into one batch: ৳3,748.50 owed, 330 tablets at 1135.9 each", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    const s = await supplier(d);
    const purchaseId = await buyBX(d, b, s);

    expect((await d.db.suppliers.get(s))?.balance).toBe(374_850);
    expect(await d.db.purchases.get(purchaseId)).toMatchObject({
      total: 374_850,
      due: 374_850,
    });
    expect(await stock(d, b)).toBe(330_000);
    const bx = await batch(d, bxId(b));
    expect(bx).toMatchObject({
      productId: b,
      batchNo: "BX-2307A",
      batchKey: "BX2307A",
      expiry: "2027-07-31",
      qty: 330_000,
      costTotal: 374_850,
      costQty: 330_000,
      mrp: 45_500,
      mrpPer: 30,
      mrpMax: 45_500,
      supplierId: s,
      firstPurchaseId: purchaseId,
      receivedAt: "2026-12-01",
      status: "active",
    });
    expect(avgCost(bx, 0)).toBeCloseTo(1135.9, 1);
    // The product now costs what this purchase cost per tablet (free box included).
    expect((await d.db.products.get(b))?.purchasePrice).toBe(1_136);
    // The movement carries the batch and its landed cost; the stored line keeps the invoice.
    expect(await d.db.stockMovements.get(`${purchaseId}:m0`)).toMatchObject({
      qtyDelta: 330_000,
      batchId: bxId(b),
      costDelta: 374_850,
    });
    expect(await d.db.purchaseItems.get(`${purchaseId}:i0`)).toMatchObject({
      factor: 30,
      freeQty: 1_000,
      batchId: bxId(b),
      expiry: "2027-07-31",
      landed: 374_850,
    });
    const op = await lastOp(d);
    expect(op.entityIds).toContain(bxId(b));
    expect(
      (op.payload as { lines: Array<{ batchId: string }> }).lines[0].batchId,
    ).toBe(bxId(b));
  });

  it("refuses a batch id that is not the one its batch no. gives", async () => {
    const d = await device();
    const b = await productB(d);
    await expect(
      run(d, "purchase.create", {
        id: newId(),
        date: "2026-12-01",
        lines: [
          {
            productId: b,
            productName: "B",
            unit: "box",
            factor: 30,
            qty: 1_000,
            unitCost: 38_250,
            batchNo: "BX1",
            expiry: "2027-07-31",
            batchId: "b_wrong",
          },
        ],
        paid: 10_000_000,
      }),
    ).rejects.toThrow("CONFLICT:invalidBatch");
  });

  it("a refused purchase takes its batch away again (and only the batch it made)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    // A batch that already holds stock: it stays, with what it had.
    await opening(d, b, [
      { batchNo: "BX-2307A", expiry: "2027-07-31", tabs: 10 },
    ]);
    const before = await batch(d, bxId(b));
    await buyBX(d, b, null);
    // And a purchase into a batch nobody had.
    await run(d, "purchase.create", {
      id: newId(),
      date: "2026-12-01",
      lines: [
        {
          productId: b,
          productName: "B",
          unit: "box",
          factor: 30,
          qty: 1_000,
          unitCost: 30_000,
          batchNo: "NEW1",
          expiry: "2028-01-31",
        },
      ],
      paid: 10_000_000,
    });
    const phantom = idOf(b, "NEW1", "2028-01-31");
    expect(await d.db.batches.get(phantom)).toBeTruthy();
    const [, , first, second] = await d.db.outbox.toArray();

    await refuse(d, second);
    expect(await d.db.batches.get(phantom)).toBeUndefined();
    await refuse(d, first);
    expect(await batch(d, bxId(b))).toMatchObject({
      qty: before.qty,
      costTotal: before.costTotal,
      costQty: before.costQty,
    });
    expect(await stock(d, b)).toBe(10_000);
  });
});

describe("selling from batches", () => {
  it("sells 1 box, 1 strip and 7 tablets offline: 283 tablets left (9 box 1 strip 3 tab)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device("cashier");
    const owner = { ...d, ctx: { ...d.ctx, role: "owner" as const } };
    const b = await productB(owner);
    await buyBX(owner, b, null);
    const saleId = await sell(d, [
      sLine(b, "box", 1_000),
      sLine(b, "strip", 1_000),
      sLine(b, "tab", 7_000),
    ]);
    expect(await stock(d, b)).toBe(283_000);
    expect((await batch(d, bxId(b))).qty).toBe(283_000);
    const product = await d.db.products.get(b);
    expect(
      formatPackQty(
        283_000,
        levelsOf(product as never),
        (u) => u,
        (n) => String(n),
      ),
    ).toBe("9 box 1 strip 3 tab");
    // Each line names its batch and costs what the batch cost (per one of the line's unit).
    const items = await d.db.saleItems
      .where("saleId")
      .equals(saleId)
      .sortBy("id");
    expect(items[0].batches).toEqual([
      expect.objectContaining({ batchId: bxId(b), qty: 30_000 }),
    ]);
    expect(items[1].unitCost).toBe(Math.round(1135.909 * 10));
    expect(items[0].priceRef).toMatchObject({ batchId: bxId(b), mrp: 45_500 });
    // A single-batch line keeps the plain movement id; it names the batch but carries no cost.
    const m = await d.db.stockMovements.get(`${saleId}:m0`);
    expect(m).toMatchObject({ batchId: bxId(b), qtyDelta: -30_000 });
    expect(m?.costDelta).toBeUndefined();
    expect((await lastOp(d)).entityIds).toContain(bxId(b));
  });

  it("allocates the §6.3 example: whole packs from one batch, the pool first, never double-booked", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d, { openingStock: 6_000 }); // the pool: 6 tablets
    await opening(d, b, [
      { batchNo: "X", expiry: "2027-03-31", tabs: 20 },
      { batchNo: "Y", expiry: "2027-11-30", tabs: 300 },
    ]);
    const X = idOf(b, "X", "2027-03-31");
    const Y = idOf(b, "Y", "2027-11-30");
    const saleId = await sell(d, [
      sLine(b, "box", 1_000),
      sLine(b, "strip", 1_000),
      sLine(b, "tab", 15_000),
    ]);
    const items = await d.db.saleItems
      .where("saleId")
      .equals(saleId)
      .sortBy("id");
    const parts = items.map((i) =>
      (i.batches ?? []).map((p) => [p.batchId, p.qty]),
    );
    expect(parts).toEqual([
      [[Y, 30_000]],
      [[X, 10_000]],
      [
        [null, 6_000],
        [X, 9_000],
      ],
    ]);
    expect((await batch(d, X)).qty).toBe(1_000);
    expect((await batch(d, Y)).qty).toBe(270_000);
    expect(await stock(d, b)).toBe(271_000); // pool 0
    // A line from two places writes one movement per place.
    const fromPool = await d.db.stockMovements.get(`${saleId}:m2.0`);
    expect(fromPool?.qtyDelta).toBe(-6_000);
    expect(fromPool?.batchId).toBeUndefined();
    expect(await d.db.stockMovements.get(`${saleId}:m2.1`)).toMatchObject({
      batchId: X,
      qtyDelta: -9_000,
    });
  });

  it("refuses a product whose only stock has expired, and an allocation naming an expired batch", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    await opening(d, b, [{ batchNo: "OLD", expiry: "2026-11-30", tabs: 50 }]);
    await expect(sell(d, [sLine(b, "tab", 1_000)])).rejects.toThrow(
      "CONFLICT:EXPIRED_BATCH",
    );
    await expect(
      sell(d, [
        sLine(b, "tab", 1_000, {
          batches: [{ batchId: idOf(b, "OLD", "2026-11-30"), qty: 1_000 }],
        }),
      ]),
    ).rejects.toThrow("CONFLICT:EXPIRED_BATCH");
    expect(await stock(d, b)).toBe(50_000);
  });

  it("follows the shop's day, not the device's: 31 Jul 23:59 Dhaka sells, 1 Aug 00:00 does not", async () => {
    const d = await device();
    at("2027-07-01T06:00:00Z");
    const b = await productB(d);
    await opening(d, b, [{ batchNo: "J", expiry: "2027-07-31", tabs: 20 }]);
    at("2027-07-31T17:59:00Z"); // 23:59 in Dhaka, still the 31st
    await sell(d, [sLine(b, "tab", 1_000)]);
    at("2027-07-31T18:00:00Z"); // 00:00 on 1 August in Dhaka (the device's UTC still says 31 July)
    await expect(sell(d, [sLine(b, "tab", 1_000)])).rejects.toThrow(
      "CONFLICT:EXPIRED_BATCH",
    );
  });

  it("stock not entered yet needs a manager (or a product still uncounted)", async () => {
    at("2026-12-01T06:00:00Z");
    const owner = await device();
    const b = await productB(owner);
    const u = await productB(owner, { stockStatus: "uncounted" });
    const cashier = {
      ...owner,
      ctx: { ...owner.ctx, role: "cashier" as const },
    };
    await expect(sell(cashier, [sLine(b, "tab", 1_000)])).rejects.toThrow(
      "CONFLICT:NEEDS_MANAGER",
    );
    // Uncounted: the cashier may sell it; it comes out of the pool, below zero.
    await sell(cashier, [sLine(u, "tab", 1_000)]);
    expect(await stock(owner, u)).toBe(-1_000);
    // A manager may (the "new stock came in, not entered yet" action).
    const manager = {
      ...owner,
      ctx: { ...owner.ctx, role: "manager" as const },
    };
    await sell(manager, [sLine(b, "tab", 2_000)]);
    expect(await stock(owner, b)).toBe(-2_000);
  });

  it("cancelling a sale taken from two batches puts each part back where it came from", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    // No batch holds a whole strip: it comes from two ("বক্সটি দুই ব্যাচ থেকে").
    await opening(d, b, [
      { batchNo: "X", expiry: "2027-03-31", tabs: 4 },
      { batchNo: "Y", expiry: "2027-11-30", tabs: 6 },
    ]);
    const X = idOf(b, "X", "2027-03-31");
    const Y = idOf(b, "Y", "2027-11-30");
    const saleId = await sell(d, [sLine(b, "strip", 1_000)]);
    expect((await batch(d, X)).qty).toBe(0);
    expect((await batch(d, Y)).qty).toBe(0);

    await run(d, "sale.void", { saleId, reason: "wrong" });
    expect((await batch(d, X)).qty).toBe(4_000);
    expect((await batch(d, Y)).qty).toBe(6_000);
    expect(await stock(d, b)).toBe(10_000);
    const voidOp = await lastOp(d);
    expect((voidOp.payload as { lines: unknown[] }).lines).toEqual([
      { productId: b, qty: 4_000, batchId: X },
      { productId: b, qty: 6_000, batchId: Y },
    ]);
    expect(voidOp.entityIds).toEqual(expect.arrayContaining([X, Y]));
    expect(await d.db.stockMovements.get(`${saleId}:vm0.1`)).toMatchObject({
      batchId: Y,
      qtyDelta: 6_000,
    });

    // Undone (the server refused the cancellation): back to as sold.
    await refuse(d, voidOp);
    expect((await batch(d, X)).qty).toBe(0);
    expect((await batch(d, Y)).qty).toBe(0);
  });

  it("a grocery sale is exactly as before: no batches, no cost on its movement", async () => {
    const d = await device();
    const milk = await grocery(d);
    const saleId = await sell(d, [
      {
        productId: milk,
        productName: "Milk",
        unit: "pcs",
        qty: 1_000,
        listPrice: 5_000,
        unitPrice: 5_000,
        unitCost: 4_000,
        discount: 0,
      },
    ]);
    const m = await d.db.stockMovements.get(`${saleId}:m0`);
    expect(m && "batchId" in m).toBe(false);
    expect(m && "costDelta" in m).toBe(false);
    const item = await d.db.saleItems.get(`${saleId}:i0`);
    expect(item && "batches" in item).toBe(false);
    expect(item?.unitCost).toBe(4_000);
    expect((await lastOp(d)).entityIds).toEqual([saleId, milk]);
    expect(await d.db.batches.count()).toBe(0);
  });
});

describe("returns", () => {
  it("a supplier return of 1 box: −30 tablets from BX2307A, worth its landed cost, the average unchanged", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    const s = await supplier(d);
    const purchaseId = await buyBX(d, b, s);
    const returnId = newId();
    await run(d, "purchaseReturn.create", {
      id: returnId,
      purchaseId,
      lines: [
        {
          itemIndex: 0,
          productId: b,
          productName: "Product B",
          unit: "box",
          qty: 1_000,
          unitCost: 38_250,
        },
      ],
      settlement: "credit",
    });
    const bx = await batch(d, bxId(b));
    expect(bx.qty).toBe(300_000);
    expect(avgCost(bx, 0)).toBeCloseTo(1135.9, 1);
    expect(await stock(d, b)).toBe(300_000);
    const ret = await d.db.returns.get(returnId);
    expect(ret?.total).toBe(34_077); // round(374850 × 30 / 330)
    expect(ret?.lines[0]).toMatchObject({
      factor: 30,
      qtyBase: 30_000,
      batchId: bxId(b),
      amount: 34_077,
    });
    expect((await d.db.suppliers.get(s))?.balance).toBe(374_850 - 34_077);
    expect(await d.db.stockMovements.get(`${returnId}:m0`)).toMatchObject({
      qtyDelta: -30_000,
      batchId: bxId(b),
      costDelta: -34_077,
    });

    // The free box can go back too (it is part of what came in).
    await run(d, "purchaseReturn.create", {
      id: newId(),
      purchaseId,
      lines: [
        {
          itemIndex: 0,
          productId: b,
          productName: "Product B",
          unit: "box",
          qty: 10_000,
          unitCost: 38_250,
        },
      ],
      settlement: "credit",
    });
    expect((await batch(d, bxId(b))).qty).toBe(0);
    expect((await batch(d, bxId(b))).costTotal).toBe(0);

    // Cancelling that return puts the stock and its cost back into the batch.
    const voidOp = await (async () => {
      const last = await lastOp(d);
      await run(d, "return.void", {
        id: (last.payload as { id: string }).id,
        reason: "x",
      });
      return lastOp(d);
    })();
    expect((await batch(d, bxId(b))).qty).toBe(300_000);
    expect((voidOp.payload as { stock: unknown[] }).stock).toEqual([
      {
        productId: b,
        qty: -300_000,
        batchId: bxId(b),
        costDelta: -(374_850 - 34_077),
      },
    ]);
  });

  it("a customer return goes back to the batches it was sold from, latest expiry first, per line", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    await opening(d, b, [
      { batchNo: "X", expiry: "2027-03-31", tabs: 4 },
      { batchNo: "Y", expiry: "2027-11-30", tabs: 6 },
      { batchNo: "Z", expiry: "2028-05-31", tabs: 8 },
    ]);
    const X = idOf(b, "X", "2027-03-31");
    const Y = idOf(b, "Y", "2027-11-30");
    const Z = idOf(b, "Z", "2028-05-31");
    const saleId = await sell(d, [
      sLine(b, "strip", 1_000),
      sLine(b, "tab", 2_000),
    ]);
    // Line 0: X 4 + Y 6 (no batch holds a whole strip); line 1: Z 2.
    const returnId = newId();
    await run(d, "saleReturn.create", {
      id: returnId,
      saleId,
      lines: [
        {
          itemIndex: 0,
          productId: b,
          productName: "Product B",
          unit: "tab",
          qty: 8_000,
          factor: 1,
          unitPrice: 1_516,
        },
        {
          itemIndex: 1,
          productId: b,
          productName: "Product B",
          unit: "tab",
          qty: 2_000,
          factor: 1,
          unitPrice: 1_516,
          restock: false,
          discardReason: "blister_opened",
        },
      ],
      restock: true,
      cashBack: 0,
    });
    const ret = await d.db.returns.get(returnId);
    expect(ret?.lines[0].batches).toEqual([
      { batchId: Y, qty: 6_000 },
      { batchId: X, qty: 2_000 },
    ]);
    expect(ret?.lines[1]).toMatchObject({
      restock: false,
      discardReason: "blister_opened",
    });
    // Line 0 back on the shelf in its two batches; line 1 not at all.
    expect((await batch(d, Y)).qty).toBe(6_000);
    expect((await batch(d, X)).qty).toBe(2_000);
    expect((await batch(d, Z)).qty).toBe(6_000);
    expect(await stock(d, b)).toBe(18_000 - 12_000 + 8_000);
    expect(await d.db.stockMovements.get(`${returnId}:m1`)).toBeUndefined();

    // A batch the line was not sold from is refused.
    await expect(
      run(d, "saleReturn.create", {
        id: newId(),
        saleId,
        lines: [
          {
            itemIndex: 0,
            productId: b,
            productName: "Product B",
            unit: "tab",
            qty: 1,
            factor: 1,
            qtyBase: 1,
            unitPrice: 1_516,
            batches: [{ batchId: Z, qty: 1 }],
          },
        ],
        restock: true,
        cashBack: 0,
      }),
    ).rejects.toThrow("CONFLICT:invalidBatch");
  });
});

describe("moving stock between batches", () => {
  it("quarantines 30 tablets into a twin: both keep the 1135.9 average", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    await buyBX(d, b, null);
    const twin = quarantineBatchId(STORE, b, bxId(b));
    const id = newId();
    await run(d, "batch.transfer", {
      id,
      productId: b,
      fromBatchId: bxId(b),
      toBatchId: twin,
      newBatch: {
        batchId: twin,
        expiry: "2027-07-31",
        quarantineOf: bxId(b),
        status: "quarantined",
      },
      qty: 30_000,
      reason: "damaged",
    });
    const from = await batch(d, bxId(b));
    const to = await batch(d, twin);
    expect(from.qty).toBe(300_000);
    expect(to).toMatchObject({
      qty: 30_000,
      status: "quarantined",
      quarantineOf: bxId(b),
      batchNo: "BX-2307A",
      expiry: "2027-07-31",
      mrp: 45_500,
    });
    expect(avgCost(from, 0)).toBeCloseTo(1135.9, 1);
    expect(avgCost(to, 0)).toBeCloseTo(1135.9, 1);
    expect(from.costTotal + to.costTotal).toBe(374_850);
    expect(await stock(d, b)).toBe(330_000); // the product's stock does not move
    const op = await lastOp(d);
    expect(op.entityIds).toEqual([id, b, bxId(b), twin]);
    expect(op.payload).toMatchObject({ cost: 34_077 });

    // Refused: the twin goes, the stock and cost go back.
    await refuse(d, op);
    expect(await d.db.batches.get(twin)).toBeUndefined();
    expect(await batch(d, bxId(b))).toMatchObject({
      qty: 330_000,
      costTotal: 374_850,
      costQty: 330_000,
    });
  });

  it("only the owner gives stock a later expiry, or moves it out of an expired batch", async () => {
    at("2026-12-01T06:00:00Z");
    const owner = await device();
    const b = await productB(owner);
    await opening(owner, b, [
      { batchNo: "X", expiry: "2027-03-31", tabs: 10 },
      { batchNo: "Y", expiry: "2027-11-30", tabs: 10 },
    ]);
    const X = idOf(b, "X", "2027-03-31");
    const Y = idOf(b, "Y", "2027-11-30");
    const manager = {
      ...owner,
      ctx: { ...owner.ctx, role: "manager" as const },
    };
    const transfer = (d: Device, from: string, to: string) =>
      run(d, "batch.transfer", {
        id: newId(),
        productId: b,
        fromBatchId: from,
        toBatchId: to,
        qty: 1_000,
      });
    await expect(transfer(manager, X, Y)).rejects.toThrow(
      "PERMISSION_DENIED:settings.manage",
    );
    await transfer(manager, Y, X); // an earlier expiry is fine
    await transfer(owner, X, Y);
    expect((await batch(owner, X)).qty).toBe(10_000);
  });

  it("merges a mistyped batch into the right one: all its stock and cost, the source marked merged", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    await opening(d, b, [
      { batchNo: "BX23O7A", expiry: "2027-07-31", tabs: 30 },
    ]);
    const wrong = idOf(b, "BX23O7A", "2027-07-31");
    const right = bxId(b);
    const id = newId();
    await run(d, "batch.merge", {
      id,
      productId: b,
      fromBatchId: wrong,
      toBatchId: right,
      newBatch: { batchId: right, batchNo: "BX-2307A", expiry: "2027-07-31" },
    });
    expect(await batch(d, wrong)).toMatchObject({
      qty: 0,
      costTotal: 0,
      costQty: 0,
      status: "merged",
      mergedInto: right,
    });
    expect(await batch(d, right)).toMatchObject({
      qty: 30_000,
      costTotal: 30_000,
      costQty: 30_000,
    });
    // A sale naming the old batch is now taken from the right one.
    await sell(d, [
      sLine(b, "tab", 1_000, { batches: [{ batchId: wrong, qty: 1_000 }] }),
    ]);
    expect((await batch(d, right)).qty).toBe(29_000);

    const mergeOp = (await d.db.outbox.toArray()).find(
      (o) => o.type === "batch.merge",
    ) as OutboxOp;
    expect(mergeOp.payload).toMatchObject({ qty: 30_000, cost: 30_000 });
  });

  it("a write-off leaves at the batch's average and names its reason; refused, it comes back", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d);
    await buyBX(d, b, null);
    const id = newId();
    await run(d, "stock.adjust", {
      id,
      movementId: `${id}:m0`,
      productId: b,
      type: "damage",
      qtyDelta: -10_000,
      batchId: bxId(b),
      reason: "expired",
    });
    expect(await d.db.stockMovements.get(`${id}:m0`)).toMatchObject({
      batchId: bxId(b),
      reason: "expired",
      costDelta: -11_359,
    });
    expect(avgCost(await batch(d, bxId(b)), 0)).toBeCloseTo(1135.9, 1);
    const op = await lastOp(d);
    expect(op.entityIds).toEqual([id, b, bxId(b)]);
    expect(op.payload).toMatchObject({ costDelta: -11_359 });
    await refuse(d, op);
    expect((await batch(d, bxId(b))).qty).toBe(330_000);
    expect(await stock(d, b)).toBe(330_000);
  });

  it("an older adjustment (only a movement id) is named after itself, so undo finds it", async () => {
    const d = await device();
    const milk = await grocery(d);
    const movementId = newId();
    await run(d, "stock.adjust", {
      productId: milk,
      movementId,
      type: "damage",
      qtyDelta: -1_000,
    });
    const op = await lastOp(d);
    expect(op.payload).toMatchObject({
      id: movementId,
      movementId: `${movementId}:m0`,
    });
    const m = await d.db.stockMovements.get(`${movementId}:m0`);
    expect(m && "batchId" in m).toBe(false);
    await refuse(d, op);
    expect(await stock(d, milk)).toBe(10_000);
  });

  it("MRP: a manager may lower it, only the owner raises it", async () => {
    at("2026-12-01T06:00:00Z");
    const owner = await device();
    const b = await productB(owner);
    await buyBX(owner, b, null);
    const manager = {
      ...owner,
      ctx: { ...owner.ctx, role: "manager" as const },
    };
    await run(manager, "batch.update", {
      batchId: bxId(b),
      productId: b,
      changes: { mrp: 45_000 },
    });
    expect(await batch(owner, bxId(b))).toMatchObject({
      mrp: 45_000,
      previousMrp: 45_500,
      mrpMax: 45_500,
    });
    await expect(
      run(manager, "batch.update", {
        batchId: bxId(b),
        productId: b,
        changes: { mrp: 46_000 },
      }),
    ).rejects.toThrow("PERMISSION_DENIED:settings.manage");
    await run(owner, "batch.update", {
      batchId: bxId(b),
      productId: b,
      changes: { mrp: 46_000 },
      reason: "new price list",
    });
    expect((await batch(owner, bxId(b))).mrpMax).toBe(46_000);
  });
});

describe("pool conversion (N12)", () => {
  it("a purchase that raises the MRP turns the pool into an old-stock batch at the old MRP", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d, { openingStock: 12_000 });
    const purchaseId = newId();
    await run(d, "purchase.create", {
      id: purchaseId,
      date: "2026-12-01",
      lines: [
        {
          productId: b,
          productName: "Product B",
          unit: "box",
          factor: 30,
          qty: 1_000,
          unitCost: 38_250,
          batchNo: "NEW",
          expiry: "2028-01-31",
          mrp: 48_000,
          mrpPer: 30,
        },
      ],
      paid: 10_000_000,
    });
    const old = batchIdFor(STORE, b, `OLD:${purchaseId}`);
    expect(await batch(d, old)).toMatchObject({
      qty: 12_000,
      receivedAt: "1970-01-01",
      mrp: 45_500,
      mrpPer: 30,
    });
    expect(await stock(d, b)).toBe(42_000);
    expect(await d.db.products.get(b)).toMatchObject({ mrp: 48_000 });
    const op = await lastOp(d);
    expect(op.payload).toMatchObject({
      poolToBatch: [{ productId: b, batchId: old, mrp: 45_500, mrpPer: 30 }],
    });
    expect(op.entityIds).toContain(old);
    // The old stock sells first, at its own price.
    const saleId = await sell(d, [sLine(b, "tab", 1_000)]);
    expect(
      (await d.db.saleItems.get(`${saleId}:i0`))?.batches?.[0]?.batchId,
    ).toBe(old);

    // Cancelling the purchase leaves the old stock where it is.
    await run(d, "purchase.void", { purchaseId, reason: "x" });
    expect((await batch(d, old)).qty).toBe(11_000);
    expect(await stock(d, b)).toBe(11_000);
  });
});

describe("overlays: a pull never makes unsynced batch work vanish", () => {
  it("replaying unconfirmed operations over the server's records gives what this device shows", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await productB(d, { openingStock: 5_000 });
    const s = await supplier(d);
    await buyBX(d, b, s);
    await opening(d, b, [{ batchNo: "X", expiry: "2027-03-31", tabs: 25 }]);
    const X = idOf(b, "X", "2027-03-31");
    // What the server has: everything so far (marked confirmed).
    await d.db.outbox.toCollection().modify({ status: "synced" });
    const server = {
      products: [await d.db.products.get(b)],
      batches: await d.db.batches.toArray(),
    };

    // Work not synced yet: sales, a cancellation, a return, transfers, a write-off, a merge.
    const sale1 = await sell(d, [
      sLine(b, "box", 1_000),
      sLine(b, "tab", 12_000),
    ]);
    await sell(d, [sLine(b, "strip", 2_000)]);
    await run(d, "sale.void", { saleId: sale1, reason: "x" });
    const sale3 = await sell(d, [sLine(b, "strip", 1_000)]);
    await run(d, "saleReturn.create", {
      id: newId(),
      saleId: sale3,
      lines: [
        {
          itemIndex: 0,
          productId: b,
          productName: "Product B",
          unit: "tab",
          qty: 3_000,
          factor: 1,
          unitPrice: 1_516,
        },
      ],
      restock: true,
      cashBack: 0,
    });
    const tid = newId();
    await run(d, "batch.transfer", {
      id: tid,
      productId: b,
      fromBatchId: bxId(b),
      toBatchId: X,
      qty: 7_000,
    });
    const aid = newId();
    await run(d, "stock.adjust", {
      id: aid,
      movementId: `${aid}:m0`,
      productId: b,
      type: "damage",
      qtyDelta: -2_000,
      batchId: X,
    });
    await run(d, "batch.update", {
      batchId: X,
      productId: b,
      changes: { note: "shelf 3", mrp: 45_000 },
    });

    const local = {
      product: await d.db.products.get(b),
      batches: await d.db.batches.toArray(),
    };
    // A pull brings the server's records back: the unconfirmed work is replayed on top.
    const wire = (docs: unknown[]) =>
      docs.map((doc) => ({ ...(doc as object), syncSeq: 1 })) as WireDoc[];
    await d.db.transaction("rw", d.db.tables, async () => {
      await applyServerDocs(d.db, "products", wire(server.products));
      await applyServerDocs(d.db, "batches", wire(server.batches));
    });
    expect((await d.db.products.get(b))?.stock).toBe(local.product?.stock);
    const pick = (x: Batch) => ({
      id: x.id,
      qty: x.qty,
      costTotal: x.costTotal,
      costQty: x.costQty,
      status: x.status,
      mrp: x.mrp,
      note: x.note,
    });
    const after = await d.db.batches.toArray();
    expect(after.map(pick).sort((p, q) => p.id.localeCompare(q.id))).toEqual(
      local.batches.map(pick).sort((p, q) => p.id.localeCompare(q.id)),
    );
  });
});
