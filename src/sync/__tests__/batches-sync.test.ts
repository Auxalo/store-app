import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { runCommand } from "@/commands/local/run";
import type { Batch } from "@/db/local/types";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";

/**
 * Batches end to end: the phone's own handlers make the payloads, the real server applies them,
 * and the records each side keeps must agree field for field (ids, quantities, costs, prices,
 * flags). Phase 1B acceptance: "after sync the server agrees".
 */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Batch Sync Pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

afterEach(() => {
  vi.useRealTimers();
});

/** The shop's clock: batch rules read "today" from it (Date only; Mongo's timers keep running). */
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};

const phone = () => createDevice(mongo, storeId, "owner", ownerId);
const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);
const serverDoc = (name: string, id: string) =>
  mongo.db
    .collection<Record<string, unknown>>(name)
    .findOne({ _id: id as never, storeId });
const bxId = (productId: string) =>
  batchIdFor(
    storeId,
    productId,
    batchIdentity({ batchNo: "BX-2307A", expiry: "2027-07-31" }),
  );

/** The fields of a batch both sides keep. */
const batchFields = (b: Record<string, unknown> | Batch | null | undefined) => {
  const r = (b ?? {}) as Record<string, unknown>;
  return {
    productId: r.productId,
    batchNo: r.batchNo,
    batchKey: r.batchKey,
    expiry: r.expiry,
    mrp: r.mrp,
    mrpPer: r.mrpPer,
    qty: r.qty,
    costTotal: r.costTotal,
    costQty: r.costQty,
    receivedAt: r.receivedAt,
    status: r.status,
  };
};

async function medicine(d: Device, openingTabs = 0) {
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
    openingStock: openingTabs * 1000,
    openingMovementId: newId(),
  });
  return id;
}

/** The §7.2 invoice: 10 boxes at TP ৳382.50 + 1 box free, 2% off, BX-2307A, expiry 07/27. */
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
    paid: supplierId ? 0 : 10_000_000,
  });
  return id;
}

const sLine = (
  productId: string,
  unit: "tab" | "strip" | "box",
  qty: number,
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
  };
};

async function sell(d: Device, lines: unknown[]) {
  const id = newId();
  await run(d, "sale.create", { id, lines, tendered: 100_000_000 });
  return id;
}

describe("a pharmacy purchase and an offline sale, phone and server", () => {
  it("agree on the batch, the product, the purchase and every sale line", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const p = await medicine(a);
    const supplierId = newId();
    await run(a, "supplier.create", { id: supplierId, name: "Square" });
    const purchaseId = await buyBX(a, p, supplierId);
    await a.sync();

    // The purchase: ৳3,748.50 owed, 330 tablets, one batch at 374 850 for 330.
    const onPhone = await a.db.batches.get(bxId(p));
    const onServer = await serverDoc("batches", bxId(p));
    expect(batchFields(onServer)).toEqual({
      productId: p,
      batchNo: "BX-2307A",
      batchKey: "BX2307A",
      expiry: "2027-07-31",
      mrp: 45_500,
      mrpPer: 30,
      qty: 330_000,
      costTotal: 374_850,
      costQty: 330_000,
      receivedAt: "2026-12-01",
      status: "active",
    });
    expect(batchFields(onPhone)).toEqual(batchFields(onServer));
    expect(await serverDoc("suppliers", supplierId)).toMatchObject({
      balance: 374_850,
    });
    const product = await serverDoc("products", p);
    expect(product).toMatchObject({
      stock: 330_000,
      purchasePrice: 1_136,
      mrp: 45_500,
      mrpPer: 30,
    });
    const mine = await a.db.products.get(p);
    expect({
      stock: mine?.stock,
      purchasePrice: mine?.purchasePrice,
      stockStatus: mine?.stockStatus ?? null,
    }).toEqual({
      stock: product?.stock,
      purchasePrice: product?.purchasePrice,
      stockStatus: product?.stockStatus ?? null,
    });
    const item = (
      (await serverDoc("purchases", purchaseId))?.items as
        | Array<Record<string, unknown>>
        | undefined
    )?.[0];
    expect(item).toMatchObject({
      factor: 30,
      freeQty: 1_000,
      batchId: bxId(p),
      landed: 374_850,
    });
    expect(await a.db.purchaseItems.get(`${purchaseId}:i0`)).toMatchObject({
      factor: item?.factor,
      freeQty: item?.freeQty,
      batchId: item?.batchId,
      landed: item?.landed,
    });

    // Offline: a box, a strip and 7 tablets (the phone allocates them itself).
    a.faults.offline = true;
    const saleId = await sell(a, [
      sLine(p, "box", 1_000),
      sLine(p, "strip", 1_000),
      sLine(p, "tab", 7_000),
    ]);
    expect((await a.db.products.get(p))?.stock).toBe(283_000);
    const phoneItems = await a.db.saleItems
      .where("saleId")
      .equals(saleId)
      .sortBy("id");
    a.faults.offline = false;
    await a.sync();

    expect(await serverDoc("products", p)).toMatchObject({ stock: 283_000 });
    expect(await serverDoc("batches", bxId(p))).toMatchObject({
      qty: 283_000,
      costTotal: 374_850,
      costQty: 330_000,
    });
    const sale = await serverDoc("sales", saleId);
    expect(sale?.flags ?? []).toEqual([]);
    const serverItems = sale?.items as Array<Record<string, unknown>>;
    expect(serverItems).toHaveLength(3);
    serverItems.forEach((s, i) => {
      expect({
        ...phoneItems[i],
        factor: phoneItems[i].factor ?? 1,
      }).toMatchObject({
        qty: s.qty,
        factor: s.factor ?? 1,
        unitPrice: s.unitPrice,
        listPrice: s.listPrice,
        unitCost: s.unitCost,
        batches: s.batches,
      });
    });
    // Each allocation's movement, under the same id on both sides.
    const moves = await mongo.db
      .collection<Record<string, unknown>>("stockMovements")
      .find({ storeId, refId: saleId })
      .toArray();
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves)
      expect(await a.db.stockMovements.get(String(m._id))).toMatchObject({
        qtyDelta: m.qtyDelta,
        batchId: m.batchId ?? null,
      });
    // After the pull the phone shows exactly the server's batch.
    expect(batchFields(await a.db.batches.get(bxId(p)))).toEqual(
      batchFields(await serverDoc("batches", bxId(p))),
    );
  });
});

describe("two phones and one batch", () => {
  it("an MRP lowered on phone B while phone A sells offline: A's sale is kept and flagged", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const b = await phone();
    const p = await medicine(a);
    await buyBX(a, p, null);
    await a.sync();
    await b.sync();

    a.faults.offline = true;
    const saleId = await sell(a, [sLine(p, "box", 1_000)]);
    await run(b, "batch.update", {
      batchId: bxId(p),
      productId: p,
      changes: { mrp: 42_000 },
    });
    await b.sync();
    a.faults.offline = false;
    await a.sync();

    expect((await serverDoc("sales", saleId))?.flags).toContain("staleMrp");
    expect(await serverDoc("batches", bxId(p))).toMatchObject({
      mrp: 42_000,
      previousMrp: 45_500,
      qty: 300_000,
    });
    // The phone shows the flag the server wrote, and the batch as it is now.
    expect((await a.db.sales.get(saleId))?.flags).toContain("staleMrp");
    expect(batchFields(await a.db.batches.get(bxId(p)))).toEqual(
      batchFields(await serverDoc("batches", bxId(p))),
    );
  });

  it("two offline phones drive the batch below zero: both sales kept, both phones agree", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const b = await phone();
    const p = await medicine(a);
    await buyBX(a, p, null);
    await a.sync();
    await b.sync();

    a.faults.offline = true;
    b.faults.offline = true;
    await sell(a, [sLine(p, "tab", 200_000)]);
    await sell(b, [sLine(p, "tab", 200_000)]);
    a.faults.offline = false;
    b.faults.offline = false;
    await a.sync();
    await b.sync();
    await a.sync();

    expect(
      await mongo.db.collection("sales").countDocuments({ storeId }),
    ).toBeGreaterThan(0);
    expect(await serverDoc("batches", bxId(p))).toMatchObject({
      qty: -70_000,
    });
    expect((await a.db.batches.get(bxId(p)))?.qty).toBe(-70_000);
    expect((await b.db.batches.get(bxId(p)))?.qty).toBe(-70_000);
    expect((await a.db.products.get(p))?.stock).toBe(-70_000);
  });
});

describe("taking back, phone and server", () => {
  it("1 box back to the supplier: the same value and the same batch cost on both sides", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const p = await medicine(a);
    const supplierId = newId();
    await run(a, "supplier.create", { id: supplierId, name: "Square" });
    const purchaseId = await buyBX(a, p, supplierId);
    const returnId = newId();
    await run(a, "purchaseReturn.create", {
      id: returnId,
      purchaseId,
      lines: [
        {
          itemIndex: 0,
          productId: p,
          productName: "Product B",
          unit: "box",
          qty: 1_000,
          unitCost: 38_250,
        },
      ],
      settlement: "credit",
    });
    const phoneReturn = await a.db.returns.get(returnId);
    const phoneBatch = batchFields(await a.db.batches.get(bxId(p)));
    await a.sync();

    const serverReturn = await serverDoc("returns", returnId);
    expect(serverReturn?.total).toBe(34_077); // round(374 850 × 30 ÷ 330)
    expect(phoneReturn?.total).toBe(serverReturn?.total);
    expect(phoneBatch).toEqual(
      batchFields(await serverDoc("batches", bxId(p))),
    );
    expect(phoneBatch).toMatchObject({
      qty: 300_000,
      costTotal: 374_850 - 34_077,
      costQty: 300_000,
    });
    expect(await serverDoc("suppliers", supplierId)).toMatchObject({
      balance: 374_850 - 34_077,
    });
  });

  it("cancelling a sale from two batches: each part back in its batch, on both sides", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const p = await medicine(a);
    await run(a, "stock.opening", {
      id: newId(),
      lines: [
        {
          productId: p,
          productName: "Product B",
          unit: "tab",
          factor: 1,
          qty: 4_000,
          batchNo: "X",
          expiry: "2027-03-31",
          unitCost: 1_000,
        },
        {
          productId: p,
          productName: "Product B",
          unit: "tab",
          factor: 1,
          qty: 20_000,
          batchNo: "Y",
          expiry: "2027-09-30",
          unitCost: 1_200,
        },
      ],
    });
    const X = batchIdFor(
      storeId,
      p,
      batchIdentity({ batchNo: "X", expiry: "2027-03-31" }),
    );
    const Y = batchIdFor(
      storeId,
      p,
      batchIdentity({ batchNo: "Y", expiry: "2027-09-30" }),
    );
    const saleId = await sell(a, [sLine(p, "tab", 10_000)]);
    expect((await a.db.batches.get(X))?.qty).toBe(0);
    expect((await a.db.batches.get(Y))?.qty).toBe(14_000);
    await a.sync();
    expect((await serverDoc("batches", X))?.qty).toBe(0);
    expect((await serverDoc("batches", Y))?.qty).toBe(14_000);
    const soldItems = (await serverDoc("sales", saleId))?.items as
      | Array<{ unitCost: number }>
      | undefined;
    const unitCost = soldItems?.[0]?.unitCost;
    // 4 tablets at 10.00 and 6 at 12.00, per tablet.
    expect(unitCost).toBe(Math.round((4 * 1_000 + 6 * 1_200) / 10));
    expect(
      (await a.db.saleItems.where("saleId").equals(saleId).first())?.unitCost,
    ).toBe(unitCost);

    await run(a, "sale.void", { saleId, reason: "wrong" });
    await a.sync();
    for (const id of [X, Y])
      expect(batchFields(await a.db.batches.get(id))).toEqual(
        batchFields(await serverDoc("batches", id)),
      );
    expect((await serverDoc("batches", X))?.qty).toBe(4_000);
    expect((await serverDoc("batches", Y))?.qty).toBe(20_000);
    expect((await serverDoc("products", p))?.stock).toBe(24_000);
  });
});

describe("old stock turned into a batch (N12), phone and server", () => {
  it("a purchase at a higher MRP moves the pool into the same old-stock batch on both sides", async () => {
    at("2026-12-11T06:00:00Z");
    const a = await phone();
    const p = await medicine(a, 12);
    const purchaseId = newId();
    await run(a, "purchase.create", {
      id: purchaseId,
      date: "2026-12-01",
      lines: [
        {
          productId: p,
          productName: "Product B",
          unit: "box",
          factor: 30,
          qty: 1_000,
          unitCost: 39_000,
          batchNo: "NEW",
          expiry: "2028-01-31",
          mrp: 48_000,
          mrpPer: 30,
        },
      ],
      paid: 10_000_000,
    });
    const phoneBatches = await a.db.batches
      .where("productId")
      .equals(p)
      .toArray();
    await a.sync();
    const serverBatches = await mongo.db
      .collection<Record<string, unknown>>("batches")
      .find({ storeId, productId: p })
      .toArray();
    expect(serverBatches).toHaveLength(2);
    expect(phoneBatches.map((b) => b.id).sort()).toEqual(
      serverBatches.map((b) => String(b._id)).sort(),
    );
    for (const b of serverBatches)
      expect(batchFields(await a.db.batches.get(String(b._id)))).toEqual(
        batchFields(b),
      );
    const old = serverBatches.find((b) => b.receivedAt === "1970-01-01");
    expect(old).toMatchObject({ qty: 12_000, mrp: 45_500, costTotal: 12_000 });
    for (const suffix of [".0", ".1"]) {
      const id = `${purchaseId}:m0${suffix}`;
      const m = await serverDoc("stockMovements", id);
      expect(m).toMatchObject({ type: "transfer" });
      const mine = await a.db.stockMovements.get(id);
      expect({
        qtyDelta: mine?.qtyDelta,
        batchId: mine?.batchId ?? null,
        costDelta: mine?.costDelta,
      }).toEqual({
        qtyDelta: m?.qtyDelta,
        batchId: m?.batchId ?? null,
        costDelta: m?.costDelta,
      });
    }
  });
});
