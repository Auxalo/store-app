import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shortListAdvanceForSale } from "@/data/ordering";
import { applyServerDocs } from "@/db/local/apply-server";
import { StoreDB } from "@/db/local/db";
import type { Batch, OutboxOp } from "@/db/local/types";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { landedCosts, purchaseTotals } from "@/lib/purchase-math";
import { shortListAdvanceId } from "@/lib/short-list";
import { tpUnitCost } from "@/lib/tp-modes";
import type { WireDoc } from "@/schemas/sync";
import { undoneByRemoving } from "@/sync/engine";
import { undoLocalEffects } from "@/sync/undo";
import { runCommand } from "../run";

/**
 * Phase 3 on one device, no server (spec Phase 3 §2, §4, §6, §7): a purchase's extra cost, due
 * date and cross-product bonus; the TP modes' unit costs through a purchase; the manager's MRP fix
 * within 24 h; the short list with its advance (a customer deposit), its moves and closes; the
 * overlays that keep unsynced work on screen, and undo when the server refuses. Grocery purchases
 * are checked to be stored exactly as before.
 */

const STORE = "store-1";
type Role = "owner" | "manager" | "cashier";

async function device(role: Role = "owner") {
  const db = new StoreDB(`phase3-${newId()}`);
  return {
    db,
    ctx: { storeId: STORE, actorUserId: `${role}-1`, role, deviceId: newId() },
  };
}
type Device = Awaited<ReturnType<typeof device>>;
const as = (d: Device, role: Role): Device => ({
  ...d,
  ctx: { ...d.ctx, role, actorUserId: `${role}-1` },
});

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);
const lastOp = async (d: Device) =>
  (await d.db.outbox.toArray()).at(-1) as OutboxOp;

/** Undoes an operation as a refusal from the server does (src/sync/engine.ts). */
async function refuse(d: Device, op: OutboxOp) {
  await d.db.transaction("rw", d.db.tables, async () => {
    await d.db.outbox.update(op.seq as number, { status: "failed" });
    await undoLocalEffects(d.db, op);
    if (undoneByRemoving(op))
      await d.db.table(op.collection).delete(op.entityId);
  });
}

afterEach(() => {
  vi.useRealTimers();
});
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};

/** A box of 3 strips of 10 tablets, box MRP ৳455 (plan §7.2). */
async function medicine(d: Device, name = "Product B") {
  const id = newId();
  await run(d, "product.create", {
    id,
    name,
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
  });
  return id;
}

async function supplier(d: Device) {
  const id = newId();
  await run(d, "supplier.create", { id, name: "Square" });
  return id;
}

async function customer(d: Device) {
  const id = newId();
  await run(d, "customer.create", { id, name: "Rahim", phone: "01711000001" });
  return id;
}

/** The §7.2 line: 10 boxes at TP ৳382.50 (or `unitCost`), 1 box free, 2% off, BX-2307A 07/27. */
const bxLine = (productId: string, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});
const bxId = (productId: string) =>
  batchIdFor(
    STORE,
    productId,
    batchIdentity({ batchNo: "BX-2307A", expiry: "2027-07-31" }),
  );

describe("purchase: extra cost and due date (plan §7.1)", () => {
  it("spreads the extra cost into the landed cost and owes it to the supplier", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await medicine(d);
    const s = await supplier(d);
    const id = newId();
    await run(d, "purchase.create", {
      id,
      supplierId: s,
      date: "2026-12-01",
      lines: [bxLine(b)],
      paid: 0,
      extraCost: 1_150,
      dueDate: "2026-12-31",
    });
    // §7.2's 374850 plus the whole extra cost (one line takes it all).
    const purchase = await d.db.purchases.get(id);
    expect(purchase).toMatchObject({
      total: 376_000,
      due: 376_000,
      extraCost: 1_150,
      dueDate: "2026-12-31",
    });
    expect((await d.db.purchaseItems.get(`${id}:i0`))?.landed).toBe(376_000);
    const batch = (await d.db.batches.get(bxId(b))) as Batch;
    expect(batch.costTotal).toBe(376_000);
    expect(batch.qty).toBe(330_000);
    // Per tablet: 376000 / 330 = 1139.39…
    expect((await d.db.products.get(b))?.purchasePrice).toBe(1_139);
    expect((await d.db.suppliers.get(s))?.balance).toBe(376_000);
    // The payload carries what the server needs to agree.
    expect((await lastOp(d)).payload).toMatchObject({
      extraCost: 1_150,
      dueDate: "2026-12-31",
    });
  });

  it("shares the extra cost over the lines exactly, by value", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const [x, y, z] = [
      await medicine(d, "X"),
      await medicine(d, "Y"),
      await medicine(d, "Z"),
    ];
    const id = newId();
    const lines = [
      bxLine(x, { unitCost: 10_001, discount: 0, freeQty: 0 }),
      bxLine(y, { unitCost: 20_003, discount: 0, freeQty: 0 }),
      bxLine(z, { unitCost: 7, discount: 0, freeQty: 0 }),
    ];
    await run(d, "purchase.create", {
      id,
      supplierId: null,
      date: "2026-12-01",
      lines,
      discount: 101,
      paid: 10_000_000,
      extraCost: 1_001,
    });
    const items = await d.db.purchaseItems
      .where("purchaseId")
      .equals(id)
      .sortBy("id");
    const landed = items.map((i) => i.landed as number);
    expect(landed).toEqual(landedCosts(lines, 101, 1_001));
    const purchase = await d.db.purchases.get(id);
    expect(landed.reduce((a, b) => a + b, 0)).toBe(purchase?.total);
    expect(purchase?.total).toBe(purchaseTotals(lines, 101, 0, 1_001).total);
  });

  it("keeps a grocery purchase exactly as before (no new fields)", async () => {
    const d = await device();
    const milk = newId();
    await run(d, "product.create", {
      id: milk,
      name: "Milk",
      sellingPrice: 5_000,
      purchasePrice: 4_000,
      openingStock: 0,
      openingMovementId: newId(),
    });
    const s = await supplier(d);
    const id = newId();
    await run(d, "purchase.create", {
      id,
      supplierId: s,
      date: "2026-12-01",
      lines: [
        {
          productId: milk,
          productName: "Milk",
          unit: "pcs",
          qty: 10_000,
          unitCost: 4_000,
        },
      ],
      paid: 0,
    });
    const purchase = await d.db.purchases.get(id);
    expect(purchase?.total).toBe(40_000);
    expect(purchase).not.toHaveProperty("extraCost");
    expect(purchase).not.toHaveProperty("dueDate");
    expect(purchase).not.toHaveProperty("moveBonusValue");
    const item = await d.db.purchaseItems.get(`${id}:i0`);
    expect(item).not.toHaveProperty("landed");
    expect(item).not.toHaveProperty("bonusForLine");
    expect((await d.db.suppliers.get(s))?.balance).toBe(40_000);
  });

  it("replays an unsynced purchase's extra cost on the supplier and the product (overlay)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await medicine(d);
    const s = await supplier(d);
    const before = {
      supplier: await d.db.suppliers.get(s),
      product: await d.db.products.get(b),
    };
    await run(d, "purchase.create", {
      id: newId(),
      supplierId: s,
      date: "2026-12-01",
      lines: [bxLine(b)],
      paid: 100_000,
      extraCost: 1_150,
    });
    const after = {
      supplier: await d.db.suppliers.get(s),
      product: await d.db.products.get(b),
    };
    // The server sends the records as they were before it saw the purchase: the device keeps its
    // unsynced purchase on top, exactly as its own handler left them.
    await d.db.transaction("rw", d.db.tables, async () => {
      await applyServerDocs(d.db, "suppliers", [
        { ...before.supplier, syncSeq: 1 } as unknown as WireDoc,
      ]);
      await applyServerDocs(d.db, "products", [
        { ...before.product, syncSeq: 2 } as unknown as WireDoc,
      ]);
    });
    expect((await d.db.suppliers.get(s))?.balance).toBe(
      after.supplier?.balance,
    );
    expect((await d.db.suppliers.get(s))?.balance).toBe(276_000);
    expect((await d.db.products.get(b))?.purchasePrice).toBe(
      after.product?.purchasePrice,
    );
    expect((await d.db.products.get(b))?.stock).toBe(after.product?.stock);
  });
});

describe("purchase: cross-product bonus (plan §7.1)", () => {
  const lines = (x: string, y: string) => [
    {
      productId: x,
      productName: "X",
      unit: "box",
      factor: 30,
      qty: 10_000,
      unitCost: 38_250,
      batchNo: "X1",
      expiry: "2027-07-31",
      mrp: 45_500,
      mrpPer: 30,
    },
    {
      productId: y,
      productName: "Y",
      unit: "box",
      factor: 30,
      qty: 0,
      freeQty: 1_000,
      unitCost: 0,
      batchNo: "Y1",
      expiry: "2027-07-31",
      mrp: 22_750,
      mrpPer: 30,
      bonusForLine: 0,
    },
  ];
  const yBatch = (y: string) =>
    batchIdFor(
      STORE,
      y,
      batchIdentity({ batchNo: "Y1", expiry: "2027-07-31" }),
    );

  it("by default the free line comes in at no cost; the toggle shares the paid line's cost", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const [x, y] = [await medicine(d, "X"), await medicine(d, "Y")];
    const off = newId();
    await run(d, "purchase.create", {
      id: off,
      supplierId: null,
      date: "2026-12-01",
      lines: lines(x, y),
      paid: 10_000_000,
    });
    expect((await d.db.purchaseItems.get(`${off}:i1`))?.bonusForLine).toBe(0);
    expect((await d.db.batches.get(yBatch(y)))?.costTotal).toBe(0);
    expect(await d.db.purchases.get(off)).not.toHaveProperty("moveBonusValue");

    const d2 = await device();
    const [x2, y2] = [await medicine(d2, "X"), await medicine(d2, "Y")];
    const on = newId();
    const input = lines(x2, y2);
    await run(d2, "purchase.create", {
      id: on,
      supplierId: null,
      date: "2026-12-01",
      lines: input,
      paid: 10_000_000,
      moveBonusValue: true,
    });
    const expected = landedCosts(input, 0, 0, { moveBonusValue: true });
    // By value at MRP: X's 10 boxes at ৳455, Y's 1 box at ৳227.50 → 20 : 1 of ৳3,825.
    expect(expected).toEqual([364_286, 18_214]);
    expect((await d2.db.batches.get(yBatch(y2)))?.costTotal).toBe(18_214);
    expect((await d2.db.purchaseItems.get(`${on}:i0`))?.landed).toBe(364_286);
    expect((await d2.db.purchases.get(on))?.total).toBe(382_500);
    expect((await d2.db.purchases.get(on))?.moveBonusValue).toBe(true);
    // X's purchase price is its share over its own 300 tablets; Y's is the share it took over its
    // 30 tablets (round(18214 / 30)), so its stock is not valued at its old price.
    expect((await d2.db.products.get(x2))?.purchasePrice).toBe(1_214);
    expect((await d2.db.products.get(y2))?.purchasePrice).toBe(607);
  });

  it("a plain paid line and an untracked free line both keep the moved cost: returning all gives back the total", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const plain = async (name: string) => {
      const id = newId();
      await run(d, "product.create", {
        id,
        name,
        unit: "pcs",
        purchasePrice: 5_000,
        sellingPrice: 6_000,
        openingStock: 0,
        openingMovementId: newId(),
      });
      return id;
    };
    const [x, y] = [await plain("X"), await plain("Y")];
    const s = await supplier(d);
    const id = newId();
    const input = [
      {
        productId: x,
        productName: "X",
        unit: "pcs",
        qty: 10_000,
        unitCost: 5_000,
      },
      {
        productId: y,
        productName: "Y",
        unit: "pcs",
        qty: 0,
        freeQty: 1_000,
        unitCost: 0,
        bonusForLine: 0,
      },
    ];
    await run(d, "purchase.create", {
      id,
      supplierId: s,
      date: "2026-12-01",
      lines: input,
      paid: 0,
      moveBonusValue: true,
    });
    expect((await d.db.purchases.get(id))?.total).toBe(50_000);
    expect((await d.db.purchaseItems.get(`${id}:i0`))?.landed).toBe(45_455);
    expect((await d.db.purchaseItems.get(`${id}:i1`))?.landed).toBe(4_545);
    // Both products are repriced from their share (nothing lost from stock value).
    expect((await d.db.products.get(x))?.purchasePrice).toBe(4_546);
    expect((await d.db.products.get(y))?.purchasePrice).toBe(4_545);

    const back = newId();
    await run(d, "purchaseReturn.create", {
      id: back,
      purchaseId: id,
      lines: [
        {
          itemIndex: 0,
          productId: x,
          productName: "X",
          unit: "pcs",
          qty: 10_000,
          unitCost: 5_000,
        },
        {
          itemIndex: 1,
          productId: y,
          productName: "Y",
          unit: "pcs",
          qty: 1_000,
          unitCost: 0,
        },
      ],
      settlement: "credit",
    });
    // The supplier is credited exactly what the purchase cost, never more.
    expect((await d.db.returns.get(back))?.total).toBe(50_000);
    expect((await d.db.suppliers.get(s))?.balance).toBe(0);
  });

  it("refuses a bonus line that names no paid line", async () => {
    const d = await device();
    const [x, y] = [await medicine(d, "X"), await medicine(d, "Y")];
    const bad: Array<Record<string, unknown>> = lines(x, y);
    bad[1] = { ...bad[1], bonusForLine: 5 };
    await expect(
      run(d, "purchase.create", {
        id: newId(),
        supplierId: null,
        date: "2026-12-01",
        lines: bad,
        paid: 10_000_000,
      }),
    ).rejects.toThrow("invalidBonusLine");
  });
});

describe("TP input modes through a purchase (plan §7.3)", () => {
  it("TP + VAT and MRP − commission give the §7.3 unit costs, as stored", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const b = await medicine(d);
    const vat = tpUnitCost("tpVat", 38_250, 240);
    const less = tpUnitCost("mrpLess", 45_500, 1_200);
    expect([vat, less]).toEqual([39_168, 40_040]);
    const id = newId();
    await run(d, "purchase.create", {
      id,
      supplierId: null,
      date: "2026-12-01",
      lines: [
        bxLine(b, { unitCost: vat, discount: 0, freeQty: 0 }),
        bxLine(b, {
          unitCost: less,
          discount: 0,
          freeQty: 0,
          batchNo: "BX-2",
        }),
      ],
      paid: 10_000_000,
    });
    const items = await d.db.purchaseItems
      .where("purchaseId")
      .equals(id)
      .sortBy("id");
    expect(items.map((i) => i.landed)).toEqual([391_680, 400_400]);
  });
});

describe("batch.update: the manager's MRP fix within 24 h (plan §9.6)", () => {
  async function bought(d: Device) {
    const b = await medicine(d);
    await run(d, "purchase.create", {
      id: newId(),
      supplierId: null,
      date: "2026-12-01",
      lines: [bxLine(b)],
      paid: 10_000_000,
    });
    return b;
  }
  const raise = (b: string, extra: Record<string, unknown> = {}) => ({
    batchId: bxId(b),
    productId: b,
    changes: { mrp: 46_000 },
    ...extra,
  });

  it("lets a manager raise it, with a reason, within 24 h of the purchase", async () => {
    at("2026-12-01T06:00:00Z");
    const owner = await device();
    const b = await bought(owner);
    const manager = as(owner, "manager");
    at("2026-12-02T05:00:00Z");
    // Not marked as a fix: still the owner's.
    await expect(run(manager, "batch.update", raise(b))).rejects.toThrow(
      "PERMISSION_DENIED:settings.manage",
    );
    // A fix needs a reason (the schema).
    await expect(
      run(manager, "batch.update", raise(b, { mrpFix: true })),
    ).rejects.toThrow();
    await run(
      manager,
      "batch.update",
      raise(b, { mrpFix: true, reason: "typed 455 for 460" }),
    );
    expect((await owner.db.batches.get(bxId(b)))?.mrp).toBe(46_000);
    expect((await lastOp(owner)).payload).toMatchObject({ mrpFix: true });
  });

  it("refuses the fix after 24 h (owner only), and a cashier never", async () => {
    at("2026-12-01T06:00:00Z");
    const owner = await device();
    const b = await bought(owner);
    at("2026-12-02T06:00:01Z");
    await expect(
      run(
        as(owner, "manager"),
        "batch.update",
        raise(b, { mrpFix: true, reason: "late" }),
      ),
    ).rejects.toThrow("PERMISSION_DENIED:settings.manage");
    await expect(
      run(
        as(owner, "cashier"),
        "batch.update",
        raise(b, { mrpFix: true, reason: "x" }),
      ),
    ).rejects.toThrow("PERMISSION_DENIED");
    // The owner raises it any time.
    await run(owner, "batch.update", raise(b, { reason: "new price list" }));
    expect((await owner.db.batches.get(bxId(b)))?.mrp).toBe(46_000);
  });
});

describe("short list (plan §7.6)", () => {
  const add = (extra: Record<string, unknown> = {}) => ({
    id: newId(),
    name: "Seclo 20",
    qtyText: "2 পাতা",
    ...extra,
  });

  it("a cashier adds a row; an advance is the customer's deposit", async () => {
    const owner = await device();
    const c = await customer(owner);
    const cashier = as(owner, "cashier");
    const row = add({ customerId: c, advance: 20_000 });
    await run(cashier, "shortList.add", row);
    expect(await owner.db.shortList.get(row.id)).toMatchObject({
      status: "open",
      advance: 20_000,
      advanceSaleId: null,
      customerId: c,
      createdBy: "cashier-1",
      version: 1,
    });
    // Store credit: the customer's balance goes below zero by the advance.
    expect((await owner.db.customers.get(c))?.balance).toBe(-20_000);
    expect(
      await owner.db.payments.get(shortListAdvanceId(row.id)),
    ).toMatchObject({ partyType: "customer", partyId: c, amount: 20_000 });
    expect(
      (await owner.db.ledgerEntries.get(`${row.id}:adv:l`))?.amountDelta,
    ).toBe(-20_000);
    expect((await lastOp(owner)).entityIds).toEqual([
      row.id,
      shortListAdvanceId(row.id),
      c,
    ]);
  });

  it("refuses an advance without a customer, and a second row with the same id", async () => {
    const d = await device("cashier");
    await expect(
      run(d, "shortList.add", add({ advance: 100 })),
    ).rejects.toThrow("customerForDue");
    const row = add();
    await run(d, "shortList.add", row);
    await expect(run(d, "shortList.add", row)).rejects.toThrow(
      "ALREADY_EXISTS",
    );
    expect(await d.db.payments.count()).toBe(0);
  });

  it("moves open → ordered → done, never back from done", async () => {
    const d = await device("cashier");
    const row = add();
    await run(d, "shortList.add", row);
    await run(d, "shortList.update", {
      id: row.id,
      changes: { status: "ordered" },
    });
    expect((await lastOp(d)).payload).toMatchObject({ baseVersion: 1 });
    await run(d, "shortList.update", {
      id: row.id,
      changes: { status: "open" },
    });
    await run(d, "shortList.update", {
      id: row.id,
      changes: { status: "done" },
    });
    const done = await d.db.shortList.get(row.id);
    expect(done).toMatchObject({ status: "done", closedBy: null, version: 4 });
    expect(done?.closedAt).toBeTruthy();
    await expect(
      run(d, "shortList.update", { id: row.id, changes: { status: "open" } }),
    ).rejects.toThrow("SHORT_LIST_STATUS");
  });

  it("uses an advance once", async () => {
    const owner = await device();
    const c = await customer(owner);
    const withAdvance = add({ customerId: c, advance: 5_000 });
    const without = add();
    await run(owner, "shortList.add", withAdvance);
    await run(owner, "shortList.add", without);
    await expect(
      run(owner, "shortList.update", {
        id: without.id,
        changes: { advanceSaleId: newId() },
      }),
    ).rejects.toThrow("NO_ADVANCE");
    const sale = newId();
    await run(owner, "shortList.update", {
      id: withAdvance.id,
      changes: { advanceSaleId: sale },
    });
    await expect(
      run(owner, "shortList.update", {
        id: withAdvance.id,
        changes: { advanceSaleId: newId() },
      }),
    ).rejects.toThrow("ADVANCE_USED");
    expect((await owner.db.shortList.get(withAdvance.id))?.advanceSaleId).toBe(
      sale,
    );
  });

  it("a purchase closes the rows still wanted (done ones stay as they are)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const [a, b, c] = [add(), add(), add()];
    for (const row of [a, b, c]) await run(d, "shortList.add", row);
    await run(d, "shortList.update", { id: c.id, changes: { status: "done" } });
    const closedAt = (await d.db.shortList.get(c.id))?.closedAt;
    at("2026-12-02T06:00:00Z");
    const purchase = newId();
    await run(d, "shortList.close", {
      ids: [a.id, b.id, c.id, a.id],
      purchaseId: purchase,
    });
    expect(await d.db.shortList.get(a.id)).toMatchObject({
      status: "done",
      closedBy: purchase,
      closedAt: "2026-12-02T06:00:00.000Z",
    });
    expect(await d.db.shortList.get(c.id)).toMatchObject({
      closedBy: null,
      closedAt,
    });
    expect((await lastOp(d)).entityIds).toEqual([a.id, b.id, c.id]);
    await expect(run(d, "shortList.close", { ids: [newId()] })).rejects.toThrow(
      "NOT_FOUND",
    );
  });

  it("the advance pays for the item when it is sold to that customer (acceptance)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const c = await customer(d);
    const b = await medicine(d);
    await run(d, "purchase.create", {
      id: newId(),
      supplierId: null,
      date: "2026-12-01",
      lines: [bxLine(b)],
      paid: 10_000_000,
    });
    const row = add({ productId: b, customerId: c, advance: 20_000 });
    await run(d, "shortList.add", row);
    // The counter: one strip at ৳150 to the customer.
    const offered = await shortListAdvanceForSale(
      "offline",
      {
        customerId: c,
        productIds: [b],
        total: 15_000,
        availableCredit: -((await d.db.customers.get(c))?.balance ?? 0),
      },
      d.db,
    );
    expect(offered.creditUsed).toBe(15_000);
    expect(offered.rows.map((r) => r.id)).toEqual([row.id]);
    const sale = newId();
    await run(d, "sale.create", {
      id: sale,
      customerId: c,
      lines: [
        {
          productId: b,
          productName: "Product B",
          unit: "strip",
          factor: 10,
          qty: 1_000,
          listPrice: 15_000,
          unitPrice: 15_000,
        },
      ],
      tendered: 0,
      creditUsed: offered.creditUsed,
    });
    for (const r of offered.rows)
      await run(d, "shortList.update", {
        id: r.id,
        changes: { advanceSaleId: sale },
      });
    expect(await d.db.sales.get(sale)).toMatchObject({
      creditUsed: 15_000,
      due: 0,
    });
    // What is left of the advance stays as credit; the row's advance is used.
    expect((await d.db.customers.get(c))?.balance).toBe(-(20_000 - 15_000));
    expect((await d.db.shortList.get(row.id))?.advanceSaleId).toBe(sale);
    expect(
      (
        await shortListAdvanceForSale(
          "offline",
          {
            customerId: c,
            productIds: [b],
            total: 15_000,
            availableCredit: 5_000,
          },
          d.db,
        )
      ).creditUsed,
    ).toBe(0);
  });

  it("refused by the server: the row, its advance payment and the balance go back", async () => {
    const d = await device();
    const c = await customer(d);
    const row = add({ customerId: c, advance: 20_000 });
    await run(d, "shortList.add", row);
    await refuse(d, await lastOp(d));
    expect(await d.db.shortList.get(row.id)).toBeUndefined();
    expect(await d.db.payments.get(shortListAdvanceId(row.id))).toBeUndefined();
    expect(await d.db.ledgerEntries.get(`${row.id}:adv:l`)).toBeUndefined();
    expect((await d.db.customers.get(c))?.balance).toBe(0);
  });

  it("keeps unsynced short-list work on top of what the server sends (overlays)", async () => {
    at("2026-12-01T06:00:00Z");
    const d = await device();
    const c = await customer(d);
    const customerBefore = await d.db.customers.get(c);
    const synced = add();
    await run(d, "shortList.add", synced);
    const serverRow = await d.db.shortList.get(synced.id);
    // That add has synced; what follows has not.
    await d.db.outbox.toCollection().modify({ status: "synced" });
    const withAdvance = add({ customerId: c, advance: 7_000 });
    await run(d, "shortList.add", withAdvance);
    await run(d, "shortList.update", {
      id: synced.id,
      changes: { status: "ordered", note: "called the rep" },
    });
    await run(d, "shortList.close", { ids: [synced.id], purchaseId: "p-1" });
    const local = await d.db.shortList.get(synced.id);

    await d.db.transaction("rw", d.db.tables, async () => {
      await applyServerDocs(d.db, "customers", [
        { ...customerBefore, syncSeq: 5 } as unknown as WireDoc,
      ]);
      await applyServerDocs(d.db, "shortList", [
        { ...serverRow, syncSeq: 6 } as unknown as WireDoc,
      ]);
    });
    expect((await d.db.customers.get(c))?.balance).toBe(-7_000);
    expect(await d.db.shortList.get(synced.id)).toMatchObject({
      status: "done",
      note: "called the rep",
      closedBy: "p-1",
      closedAt: local?.closedAt,
      version: (serverRow?.version ?? 0) + 2,
    });
  });
});
