import { randomUUID } from "node:crypto";
import type { Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import {
  batchIdentity,
  batchIdFor,
  oldStockKey,
  quarantineKey,
} from "@/lib/batches";
import { levelPrice } from "@/lib/packs";
import type { OpEnvelope, PushResult } from "@/schemas/sync";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { serverBatchReports } from "../batch-reports";
import { runOnlineCommand } from "../online-commands";
import { handlePull, UpgradeRequiredError } from "../sync/pull";
import { handlePush } from "../sync/push";
import { verifyStock } from "../verify-stock";

/**
 * Pharmacy mode, Phase 1B, on the server: batches and expiry (plan §6, spec §6 acceptance). A
 * purchase brings stock into a batch with its landed cost; sales, voids and returns move each
 * batch they name; an offline sale is never refused for what changed since (it is flagged
 * instead), while an online sale is refused before anything leaves the shop. Grocery behaviour is
 * covered by the other server tests, which keep passing unchanged.
 */

let mongo: TestMongo;
let storeId: string;
let owner: string;
let manager: string;
const device = randomUUID();

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore();
  await mongo.enableAudit(storeId);
  owner = await mongo.seedUser(storeId, "owner");
  manager = await mongo.seedUser(storeId, "manager");
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

let clock = Date.parse("2026-10-02T10:00:00.000Z");
const tick = () => {
  clock += 1000;
  return new Date(clock).toISOString();
};

function op(
  type: string,
  payload: unknown,
  o: Partial<OpEnvelope> = {},
): OpEnvelope {
  return {
    operationId: randomUUID(),
    type,
    schemaVersion: OP_SCHEMA_VERSION,
    payload,
    actorUserId: owner,
    deviceId: device,
    createdAt: tick(),
    ...o,
  };
}

async function push(...ops: OpEnvelope[]): Promise<PushResult[]> {
  const res = await handlePush(
    mongo,
    { storeId, deviceId: device },
    { deviceId: device, appVersion: "0.3.0", ops },
  );
  return res.results;
}

const col = (name: string) => mongo.db.collection(name);
const productOf = (id: string) => col("products").findOne({ _id: id as never });
const stockOf = async (id: string) => (await productOf(id))?.stock as number;
const batchOf = (id: string) => col("batches").findOne({ _id: id as never });

// Product B: a box of 3 strips of 10 tablets, ৳455 printed on the box.
const MRP = { mrp: 45_500, mrpPer: 30 };
const TAB = levelPrice(MRP.mrp, MRP.mrpPer, 1);
const STRIP = levelPrice(MRP.mrp, MRP.mrpPer, 10);
const BOX = levelPrice(MRP.mrp, MRP.mrpPer, 30);
const EXPIRY = "2027-07-31";

async function addMedicine(extra: Record<string, unknown> = {}) {
  const id = randomUUID();
  const [result] = await push(
    op("product.create", {
      id,
      name: "Product B",
      nameBn: "",
      sku: "",
      barcode: "",
      categoryId: null,
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1,
      lowStockThreshold: 0,
      description: "",
      isActive: true,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      ...MRP,
      trackBatch: true,
      openingStock: 0,
      openingMovementId: randomUUID(),
      ...extra,
    }),
  );
  expect(result.status).toBe("applied");
  return id;
}

async function addSupplier() {
  const id = randomUUID();
  await push(op("supplier.create", { id, name: "Square Pharma" }));
  return id;
}

const batchFor = (productId: string, batchNo: string, expiry = EXPIRY) =>
  batchIdFor(storeId, productId, batchIdentity({ batchNo, expiry }));

/** 10 boxes at ৳374.85 + 1 free, batch BX2307A, expiry 07/27, nothing paid. */
function purchaseOf(
  productId: string,
  supplierId: string | null,
  over: Record<string, unknown> = {},
  line: Record<string, unknown> = {},
) {
  const id = randomUUID();
  const batchNo = (line.batchNo as string) ?? "BX2307A";
  const expiry = (line.expiry as string) ?? EXPIRY;
  return {
    id,
    batchId: batchFor(productId, batchNo, expiry),
    payload: {
      id,
      purchaseNo: `P-B-${Math.floor(Math.random() * 90_000 + 10_000)}`,
      supplierId,
      supplierName: supplierId ? "Square Pharma" : "",
      invoiceRef: "",
      date: "2026-10-02",
      lines: [
        {
          productId,
          productName: "Product B",
          productNameBn: "",
          unit: "box",
          factor: 30,
          qty: 10_000,
          freeQty: 1000,
          unitCost: 37_485,
          discount: 0,
          batchNo,
          expiry,
          mfgDate: null,
          ...MRP,
          batchId: batchFor(productId, batchNo, expiry),
          ...line,
        },
      ],
      discount: 0,
      paid: 0,
      paymentMethod: "cash",
      notes: "",
      updateCosts: true,
      ...over,
    },
  };
}

async function stocked(over: Record<string, unknown> = {}) {
  const productId = await addMedicine();
  const supplierId = await addSupplier();
  const p = purchaseOf(productId, supplierId, {}, over);
  const [result] = await push(op("purchase.create", p.payload));
  expect(result.status).toBe("applied");
  return { productId, supplierId, purchase: p, batchId: p.batchId };
}

const part = (batchId: string | null, qty: number, expiry = EXPIRY) => ({
  batchId,
  qty,
  batchNo: "BX2307A",
  expiry,
  ...MRP,
});

function line(
  productId: string,
  unit: "tab" | "strip" | "box",
  count: number,
  batches: unknown[],
  over: Record<string, unknown> = {},
) {
  const factor = unit === "box" ? 30 : unit === "strip" ? 10 : 1;
  const price = levelPrice(MRP.mrp, MRP.mrpPer, factor);
  const first = batches[0] as { batchId: string | null } | undefined;
  return {
    productId,
    productName: "Product B",
    productNameBn: "",
    unit,
    qty: count * 1000,
    factor,
    priceRef: { batchId: first?.batchId ?? null, ...MRP },
    listPrice: price,
    unitPrice: price,
    unitCost: 0,
    discount: 0,
    batches,
    ...over,
  };
}

let invoice = 0;
function sale(lines: unknown[], over: Record<string, unknown> = {}) {
  const id = randomUUID();
  return {
    id,
    payload: {
      id,
      invoiceNo: `PB-${String(++invoice).padStart(4, "0")}`,
      customerId: null,
      customerName: "",
      lines,
      discount: 0,
      tendered: 10_000_000,
      paymentMethod: "cash",
      notes: "",
      ...over,
    },
  };
}

const avgPerTab = (b: { costTotal: number; costQty: number }) =>
  (b.costTotal * 1000) / b.costQty;

describe("a purchase into a batch", () => {
  it("10 + 1 boxes: ৳3,748.50 owed, 330 tablets in one batch at 1135.9 each", async () => {
    const { productId, supplierId, purchase, batchId } = await stocked();
    const stored = await col("purchases").findOne({
      _id: purchase.id as never,
    });
    expect(stored).toMatchObject({ total: 374_850, due: 374_850 });
    expect(stored?.items[0]).toMatchObject({
      factor: 30,
      freeQty: 1000,
      batchId,
      landed: 374_850,
    });
    expect(
      (await col("suppliers").findOne({ _id: supplierId as never }))?.balance,
    ).toBe(374_850);
    const batch = await batchOf(batchId);
    expect(batch).toMatchObject({
      productId,
      batchNo: "BX2307A",
      expiry: EXPIRY,
      qty: 330_000,
      costTotal: 374_850,
      costQty: 330_000,
      ...MRP,
    });
    expect(avgPerTab(batch as never)).toBeCloseTo(1135.9, 1);
    expect(await stockOf(productId)).toBe(330_000);
    // The purchase price is per tablet, free ones included.
    expect((await productOf(productId))?.purchasePrice).toBe(1136);
    expect(
      await col("stockMovements").findOne({
        _id: `${purchase.id}:m0` as never,
      }),
    ).toMatchObject({ batchId, qtyDelta: 330_000, costDelta: 374_850 });
    // The shop now keeps batches: pulls include them, and old apps are turned away.
    expect(
      (await col("stores").findOne({ _id: storeId as never }))?.usesBatches,
    ).toBe(true);
  });

  it("refuses a batch id worked out for another shop, and files the batch under the right one", async () => {
    const productId = await addMedicine();
    const p = purchaseOf(productId, null, { paid: 374_850 });
    p.payload.lines[0].batchId = batchIdFor(
      "another-shop",
      productId,
      "BX2307A",
    );
    const [result] = await push(op("purchase.create", p.payload));
    expect(result.status).toBe("applied");
    expect((await batchOf(p.batchId))?.qty).toBe(330_000);
  });

  it("a lower MRP on a later invoice of the same batch is taken; a higher one is only flagged", async () => {
    const { productId, supplierId } = await stocked();
    const lower = purchaseOf(productId, supplierId, {}, { mrp: 42_000 });
    await push(op("purchase.create", lower.payload));
    expect((await batchOf(lower.batchId))?.mrp).toBe(42_000);
    const higher = purchaseOf(productId, supplierId, {}, { mrp: 50_000 });
    await push(op("purchase.create", higher.payload));
    expect((await batchOf(higher.batchId))?.mrp).toBe(42_000);
    const stored = await col("purchases").findOne({
      _id: higher.id as never,
    });
    expect(stored?.items[0].flags).toContain("mrpMismatch");
  });

  // Plan §12 row 42: some of it was sold already; the cancellation is still taken, the batch goes
  // below zero (a stock problem to fix) and its cost comes out in full.
  it("a purchase cancelled after part of it was sold: accepted, the batch below zero, its cost reversed", async () => {
    const { productId, purchase, batchId } = await stocked();
    const s = sale([line(productId, "box", 1, [part(batchId, 30_000)])]);
    expect((await push(op("sale.create", s.payload)))[0].status).toBe(
      "applied",
    );
    const [result] = await push(
      op("purchase.void", {
        purchaseId: purchase.id,
        reason: "wrong supplier",
        lines: [],
      }),
    );
    expect(result.status).toBe("applied");
    expect(await batchOf(batchId)).toMatchObject({
      qty: -30_000,
      costTotal: 0,
      costQty: 0,
    });
    expect(await stockOf(productId)).toBe(-30_000);
    const reports = await serverBatchReports(mongo.db, {
      storeId,
      canSeeCost: true,
    });
    expect(reports.problems.problems).toContainEqual(
      expect.objectContaining({ kind: "negativeBatch", batchId }),
    );
  });

  it("a cancelled purchase takes its batch's quantity and cost back out", async () => {
    const { productId, purchase, batchId } = await stocked();
    const [result] = await push(
      op("purchase.void", {
        purchaseId: purchase.id,
        reason: "wrong",
        lines: [],
      }),
    );
    expect(result.status).toBe("applied");
    expect(await batchOf(batchId)).toMatchObject({
      qty: 0,
      costTotal: 0,
      costQty: 0,
    });
    expect(await stockOf(productId)).toBe(0);
  });
});

describe("selling from batches (pushed from a phone)", () => {
  it("a box, a strip and 7 tablets leave 283 tablets, on the server as on the phone", async () => {
    const { productId, batchId } = await stocked();
    const s = sale([
      line(productId, "box", 1, [part(batchId, 30_000)]),
      line(productId, "strip", 1, [part(batchId, 10_000)]),
      line(productId, "tab", 7, [part(batchId, 7000)]),
    ]);
    const [result] = await push(op("sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect(await stockOf(productId)).toBe(283_000);
    expect((await batchOf(batchId))?.qty).toBe(283_000);
    // A sale moves no cost: the batch's average stays.
    expect(await batchOf(batchId)).toMatchObject({
      costTotal: 374_850,
      costQty: 330_000,
    });
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.flags ?? []).toEqual([]);
    expect(stored?.items[0]).toMatchObject({
      listPrice: BOX,
      // 30 tablets at the batch's exact average (374 850 ÷ 330 each).
      unitCost: Math.round((374_850 * 30) / 330),
      batches: [{ batchId, qty: 30_000 }],
    });
    expect(
      await col("stockMovements").findOne({ _id: `${s.id}:m1` as never }),
    ).toMatchObject({ batchId, qtyDelta: -10_000 });
    expect(STRIP).toBe(15_166);
    expect(TAB).toBe(1516);
  });

  it("a sale of an expired batch is kept and flagged; the shop's day decides, not the phone's", async () => {
    const { productId, batchId } = await stocked();
    // The server's clock moves too (a sale dated ahead of it would be re-dated to now).
    const at = async (iso: string, payload: unknown) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(iso));
      try {
        return await push(op("sale.create", payload, { createdAt: iso }));
      } finally {
        vi.useRealTimers();
      }
    };
    // 2027-07-31 23:59 in Dhaka: still sellable.
    const before = sale([line(productId, "tab", 1, [part(batchId, 1000)])]);
    await at("2027-07-31T17:59:00.000Z", before.payload);
    expect(
      (await col("sales").findOne({ _id: before.id as never }))?.flags ?? [],
    ).not.toContain("expiredBatch");
    // 2027-08-01 00:00 in Dhaka (still the 31st in UTC): expired.
    const after = sale([line(productId, "tab", 1, [part(batchId, 1000)])]);
    const [result] = await at("2027-07-31T18:00:00.000Z", after.payload);
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: after.id as never }))?.flags,
    ).toContain("expiredBatch");
    expect((await batchOf(batchId))?.qty).toBe(328_000);
  });

  it("an MRP lowered on another device: the phone's sale at the old MRP is kept and flagged", async () => {
    const { productId, batchId } = await stocked();
    const batch = await batchOf(batchId);
    const [lowered] = await push(
      op("batch.update", {
        batchId,
        productId,
        changes: { mrp: 42_000, mrpPer: 30 },
        reason: "",
        baseVersion: batch?.version,
      }),
    );
    expect(lowered.status).toBe("applied");
    expect((await batchOf(batchId))?.previousMrp).toBe(45_500);
    const s = sale([line(productId, "box", 1, [part(batchId, 30_000)])]);
    const [result] = await push(op("sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: s.id as never }))?.flags,
    ).toContain("staleMrp");
  });

  it("two phones drive a batch below zero: both sales kept, and it shows as a stock problem", async () => {
    const { productId, batchId } = await stocked();
    const a = sale([line(productId, "tab", 200, [part(batchId, 200_000)])]);
    const b = sale([line(productId, "tab", 200, [part(batchId, 200_000)])]);
    const results = await push(
      op("sale.create", a.payload),
      op("sale.create", b.payload),
    );
    expect(results.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect((await batchOf(batchId))?.qty).toBe(-70_000);
    const reports = await serverBatchReports(mongo.db, {
      storeId,
      canSeeCost: true,
    });
    expect(reports.problems.problems).toContainEqual(
      expect.objectContaining({ kind: "negativeBatch", batchId }),
    );
  });

  it("a batch the server has not heard of becomes a stub, filled in by its purchase later", async () => {
    const productId = await addMedicine();
    const stubId = batchFor(productId, "NEW1");
    const s = sale([
      line(productId, "tab", 5, [{ ...part(stubId, 5000), batchNo: "NEW1" }]),
    ]);
    const [result] = await push(op("sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect(await batchOf(stubId)).toMatchObject({ stub: true, qty: -5000 });
    const p = purchaseOf(
      productId,
      null,
      { paid: 374_850 },
      { batchNo: "NEW1" },
    );
    await push(op("purchase.create", p.payload));
    const filled = await batchOf(stubId);
    expect(filled?.stub ?? false).toBe(false);
    expect(filled?.qty).toBe(325_000);
  });

  it("a sale naming another product's batch takes that line from its own pool", async () => {
    const { batchId } = await stocked();
    const other = await addMedicine();
    const s = sale([line(other, "tab", 2, [part(batchId, 2000)])]);
    const [result] = await push(op("sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect((await batchOf(batchId))?.qty).toBe(330_000);
    expect(await stockOf(other)).toBe(-2000);
  });
});

describe("taking back and cancelling", () => {
  it("cancelling a sale from two batches puts each part back in its own batch", async () => {
    const first = await stocked();
    const p2 = purchaseOf(
      first.productId,
      first.supplierId,
      {},
      {
        batchNo: "BX2401",
        expiry: "2028-01-31",
      },
    );
    await push(op("purchase.create", p2.payload));
    const s = sale([
      line(first.productId, "tab", 30, [
        part(first.batchId, 20_000),
        { ...part(p2.batchId, 10_000, "2028-01-31"), batchNo: "BX2401" },
      ]),
    ]);
    await push(op("sale.create", s.payload));
    expect((await batchOf(first.batchId))?.qty).toBe(310_000);
    expect((await batchOf(p2.batchId))?.qty).toBe(320_000);
    const [voided] = await push(
      op("sale.void", {
        saleId: s.id,
        reason: "test",
        customerId: null,
        due: 0,
        // What the phone put back (the server works out its own from the stored sale).
        lines: [
          { productId: first.productId, qty: 20_000, batchId: first.batchId },
          { productId: first.productId, qty: 10_000, batchId: p2.batchId },
        ],
      }),
    );
    expect(voided).toMatchObject({ status: "applied" });
    expect((await batchOf(first.batchId))?.qty).toBe(330_000);
    expect((await batchOf(p2.batchId))?.qty).toBe(330_000);
    expect(
      await col("stockMovements").findOne({ _id: `${s.id}:vm0.1` as never }),
    ).toMatchObject({ batchId: p2.batchId, qtyDelta: 10_000 });
  });

  it("a sale return goes back to its batch, and cancelling the return takes it out again", async () => {
    const { productId, batchId } = await stocked();
    const s = sale([line(productId, "strip", 1, [part(batchId, 10_000)])]);
    await push(op("sale.create", s.payload));
    const r = {
      id: randomUUID(),
      saleId: s.id,
      returnNo: `R-B-${Math.floor(Math.random() * 90_000 + 10_000)}`,
      customerId: null,
      lines: [
        {
          itemIndex: 0,
          productId,
          productName: "Product B",
          productNameBn: "",
          unit: "tab",
          qty: 4000,
          factor: 1,
          qtyBase: 4000,
          unitPrice: 0,
        },
      ],
      settlement: "cash",
      restock: true,
      notes: "",
    };
    const [returned] = await push(op("saleReturn.create", r));
    expect(returned.status).toBe("applied");
    expect((await batchOf(batchId))?.qty).toBe(324_000);
    expect(
      (await col("returns").findOne({ _id: r.id as never }))?.lines[0].batches,
    ).toEqual([{ batchId, qty: 4000 }]);
    const [undone] = await push(
      op("return.void", { id: r.id, reason: "", stock: [] }),
    );
    expect(undone.status).toBe("applied");
    expect((await batchOf(batchId))?.qty).toBe(320_000);
  });

  it("a line not put back on the shelf leaves its batch alone", async () => {
    const { productId, batchId } = await stocked();
    const s = sale([line(productId, "strip", 1, [part(batchId, 10_000)])]);
    await push(op("sale.create", s.payload));
    const [result] = await push(
      op("saleReturn.create", {
        id: randomUUID(),
        saleId: s.id,
        returnNo: "R-B-DISCARD",
        customerId: null,
        lines: [
          {
            itemIndex: 0,
            productId,
            productName: "Product B",
            productNameBn: "",
            unit: "strip",
            qty: 1000,
            factor: 10,
            unitPrice: 0,
            restock: false,
            discardReason: "blister_opened",
          },
        ],
        settlement: "cash",
        restock: true,
        notes: "",
      }),
    );
    expect(result.status).toBe("applied");
    expect((await batchOf(batchId))?.qty).toBe(320_000);
  });

  // Plan §12 row 47: a return names the batch it was sold from; merged since, it goes to the
  // batch that holds that stock now, and a quarantined batch stays quarantined.
  it("a return to a batch merged since goes to its target; a quarantined batch stays quarantined", async () => {
    const first = await stocked();
    const p2 = purchaseOf(
      first.productId,
      first.supplierId,
      {},
      { batchNo: "BX2401", expiry: "2028-01-31" },
    );
    await push(op("purchase.create", p2.payload));
    const s = sale([
      line(first.productId, "strip", 1, [part(first.batchId, 10_000)]),
      line(first.productId, "strip", 1, [
        { ...part(p2.batchId, 10_000, "2028-01-31"), batchNo: "BX2401" },
      ]),
    ]);
    expect((await push(op("sale.create", s.payload)))[0].status).toBe(
      "applied",
    );
    // BX2307A (earlier expiry) into BX2401 is a correction the owner may make.
    const [merged] = await push(
      op("batch.merge", {
        id: randomUUID(),
        productId: first.productId,
        fromBatchId: first.batchId,
        toBatchId: p2.batchId,
        reason: "typo",
        note: "",
      }),
    );
    expect(merged.status).toBe("applied");
    expect(await batchOf(first.batchId)).toMatchObject({
      status: "merged",
      mergedInto: p2.batchId,
      qty: 0,
    });
    expect((await batchOf(p2.batchId))?.qty).toBe(320_000 + 320_000);
    const second = await batchOf(p2.batchId);
    await push(
      op("batch.update", {
        batchId: p2.batchId,
        productId: first.productId,
        changes: { status: "quarantined" },
        reason: "",
        baseVersion: second?.version,
      }),
    );
    const back = (itemIndex: number) => ({
      itemIndex,
      productId: first.productId,
      productName: "Product B",
      productNameBn: "",
      unit: "strip",
      qty: 1000,
      factor: 10,
      qtyBase: 10_000,
      unitPrice: 0,
    });
    const [returned] = await push(
      op("saleReturn.create", {
        id: randomUUID(),
        saleId: s.id,
        returnNo: "R-B-MERGED",
        customerId: null,
        lines: [back(0), back(1)],
        settlement: "cash",
        restock: true,
        notes: "",
      }),
    );
    expect(returned.status).toBe("applied");
    expect(await batchOf(first.batchId)).toMatchObject({
      status: "merged",
      qty: 0,
    });
    expect(await batchOf(p2.batchId)).toMatchObject({
      status: "quarantined",
      qty: 660_000,
    });
  });

  it("1 box back to the supplier: −30 tablets from BX2307A at its landed value, the average unchanged", async () => {
    const { productId, supplierId, purchase, batchId } = await stocked();
    const r = {
      id: randomUUID(),
      purchaseId: purchase.id,
      returnNo: "PR-B-1",
      supplierId,
      lines: [
        {
          itemIndex: 0,
          productId,
          productName: "Product B",
          productNameBn: "",
          unit: "box",
          factor: 30,
          qty: 1000,
          unitCost: 37_485,
        },
      ],
      settlement: "credit",
      notes: "",
    };
    const [result] = await push(op("purchaseReturn.create", r));
    expect(result.status).toBe("applied");
    const value = Math.round((374_850 * 30) / 330);
    const stored = await col("returns").findOne({ _id: r.id as never });
    expect(stored).toMatchObject({ total: value });
    expect(stored?.lines[0]).toMatchObject({ batchId, qtyBase: 30_000 });
    const batch = await batchOf(batchId);
    expect(batch).toMatchObject({
      qty: 300_000,
      costTotal: 374_850 - value,
      costQty: 300_000,
    });
    expect(avgPerTab(batch as never)).toBeCloseTo(1135.9, 1);
    expect(
      (await col("suppliers").findOne({ _id: supplierId as never }))?.balance,
    ).toBe(374_850 - value);
  });

  it("30 tablets set aside in quarantine: both halves keep the 1135.9 average", async () => {
    const { productId, batchId } = await stocked();
    const twin = batchIdFor(storeId, productId, quarantineKey(batchId));
    const [result] = await push(
      op("batch.transfer", {
        id: randomUUID(),
        productId,
        fromBatchId: batchId,
        toBatchId: twin,
        newBatch: {
          batchId: twin,
          batchNo: "BX2307A",
          expiry: EXPIRY,
          mfgDate: null,
          ...MRP,
          quarantineOf: batchId,
          status: "quarantined",
        },
        qty: 30_000,
        reason: "damaged",
        note: "",
      }),
    );
    expect(result.status).toBe("applied");
    const source = await batchOf(batchId);
    const target = await batchOf(twin);
    expect(source?.qty).toBe(300_000);
    expect(target).toMatchObject({ qty: 30_000, status: "quarantined" });
    expect(avgPerTab(source as never)).toBeCloseTo(1135.9, 0);
    expect(avgPerTab(target as never)).toBeCloseTo(1135.9, 0);
    expect(Number(source?.costTotal) + Number(target?.costTotal)).toBe(374_850);
  });

  it("damage written off a batch takes its cost out with it", async () => {
    const { productId, batchId } = await stocked();
    const id = randomUUID();
    const [result] = await push(
      op("stock.adjust", {
        id,
        productId,
        movementId: `${id}:m0`,
        type: "damage",
        qtyDelta: -10_000,
        note: "",
        batchId,
        reason: "damaged",
      }),
    );
    expect(result.status).toBe("applied");
    const batch = await batchOf(batchId);
    expect(batch?.qty).toBe(320_000);
    expect(batch?.costQty).toBe(320_000);
    expect(avgPerTab(batch as never)).toBeCloseTo(1135.9, 0);
    expect(await stockOf(productId)).toBe(320_000);
  });

  it("only the owner may raise a batch's MRP", async () => {
    const { productId, batchId } = await stocked();
    const batch = await batchOf(batchId);
    const [refused] = await push(
      op(
        "batch.update",
        {
          batchId,
          productId,
          changes: { mrp: 50_000, mrpPer: 30 },
          reason: "",
          baseVersion: batch?.version,
        },
        { actorUserId: manager },
      ),
    );
    expect(refused).toMatchObject({ status: "rejected", error: "FORBIDDEN" });
  });
});

describe("old stock, merged batches and cancelling", () => {
  /** A medicine with 20 tablets in its pool (no batch), at the box MRP ৳455. */
  async function pooled() {
    const productId = await addMedicine({ openingStock: 20_000 });
    expect(await stockOf(productId)).toBe(20_000);
    return productId;
  }

  /** A purchase at ৳480 a box, which turns the pool into an old-stock batch. */
  function raising(productId: string) {
    const p = purchaseOf(
      productId,
      null,
      { paid: 10_000_000 },
      { mrp: 48_000 },
    );
    const oldId = batchIdFor(storeId, productId, oldStockKey(p.id));
    (p.payload as Record<string, unknown>).poolToBatch = [
      { productId, batchId: oldId, ...MRP },
    ];
    return { ...p, oldId };
  }

  it("cancelling a purchase leaves its old-stock batch as it is (as on the phone)", async () => {
    const productId = await pooled();
    const p = raising(productId);
    expect((await push(op("purchase.create", p.payload)))[0].status).toBe(
      "applied",
    );
    expect(await batchOf(p.oldId)).toMatchObject({ qty: 20_000, ...MRP });
    const s = sale([
      line(productId, "tab", 5, [
        { ...part(p.oldId, 5000, "9999-12-31"), batchNo: "" },
      ]),
    ]);
    expect((await push(op("sale.create", s.payload)))[0].status).toBe(
      "applied",
    );
    const [voided] = await push(
      op("purchase.void", { purchaseId: p.id, reason: "wrong", lines: [] }),
    );
    expect(voided.status).toBe("applied");
    // 20 + 330 − 5 − 330: the 15 old tablets are still in their batch, at their own MRP.
    expect(await stockOf(productId)).toBe(15_000);
    expect(await batchOf(p.oldId)).toMatchObject({ qty: 15_000, ...MRP });
    expect(await batchOf(p.batchId)).toMatchObject({ qty: 0, costTotal: 0 });
    expect(
      await col("stockMovements").countDocuments({
        _id: { $regex: `^${p.id}:vm0\\.` } as never,
      }),
    ).toBe(0);
  });

  it("an old-stock conversion is answered even when the pool here is empty by now", async () => {
    const productId = await pooled();
    // Another phone sold the 20 pooled tablets.
    const s = sale([line(productId, "tab", 20, [])]);
    expect((await push(op("sale.create", s.payload)))[0].status).toBe(
      "applied",
    );
    const p = raising(productId);
    const [result] = await push(op("purchase.create", p.payload));
    expect(result.status).toBe("applied");
    // The phone made that batch and its two movements: the server's (empty) copies come back.
    expect(await batchOf(p.oldId)).toMatchObject({ qty: 0, costTotal: 0 });
    const back =
      (
        result as {
          docs?: Array<{
            collection: string;
            doc: { id: string; qty?: number; qtyDelta?: number };
          }>;
        }
      ).docs ?? [];
    expect(
      back.some((d) => d.collection === "batches" && d.doc.id === p.oldId),
    ).toBe(true);
    for (const suffix of [".0", ".1"])
      expect(
        back.find((d) => d.doc.id === `${p.id}:m0${suffix}`)?.doc.qtyDelta,
      ).toBe(0);
    expect(await stockOf(productId)).toBe(330_000);
  });

  async function mergedPair() {
    const first = await stocked();
    const p2 = purchaseOf(
      first.productId,
      first.supplierId,
      {},
      { batchNo: "BX2401", expiry: "2028-01-31" },
    );
    expect((await push(op("purchase.create", p2.payload)))[0].status).toBe(
      "applied",
    );
    const [merged] = await push(
      op("batch.merge", {
        id: randomUUID(),
        productId: first.productId,
        fromBatchId: first.batchId,
        toBatchId: p2.batchId,
        reason: "typo",
        note: "",
      }),
    );
    expect(merged.status).toBe("applied");
    expect((await batchOf(p2.batchId))?.qty).toBe(660_000);
    return { ...first, target: p2.batchId };
  }

  it("cancelling a purchase whose batch was merged since takes its stock out of the target", async () => {
    const { productId, purchase, batchId, target } = await mergedPair();
    const [voided] = await push(
      op("purchase.void", {
        purchaseId: purchase.id,
        reason: "wrong",
        lines: [],
      }),
    );
    expect(voided.status).toBe("applied");
    expect(await stockOf(productId)).toBe(330_000);
    expect(await batchOf(batchId)).toMatchObject({ qty: 0, costTotal: 0 });
    expect((await batchOf(target))?.qty).toBe(330_000);
    expect(
      await col("stockMovements").findOne({
        _id: `${purchase.id}:vm0` as never,
      }),
    ).toMatchObject({ batchId: target, qtyDelta: -330_000 });
  });

  it("a stale phone's write-off on a merged batch comes off the batch it was merged into", async () => {
    const { productId, batchId, target } = await mergedPair();
    const id = randomUUID();
    const [result] = await push(
      op("stock.adjust", {
        id,
        productId,
        movementId: `${id}:m0`,
        type: "damage",
        qtyDelta: -10_000,
        note: "",
        batchId,
        reason: "damaged",
      }),
    );
    expect(result.status).toBe("applied");
    expect(await stockOf(productId)).toBe(650_000);
    expect((await batchOf(batchId))?.qty).toBe(0);
    expect((await batchOf(target))?.qty).toBe(650_000);
    expect(
      await col("stockMovements").findOne({ _id: `${id}:m0` as never }),
    ).toMatchObject({ batchId: target });
  });
});

describe("a phone's sale priced from an MRP that has moved since", () => {
  let cashier: string;
  beforeAll(async () => {
    cashier = await mongo.seedUser(storeId, "cashier");
  });

  const strip = (productId: string, batchId: string | null) =>
    line(
      productId,
      "strip",
      1,
      batchId ? [part(batchId, 10_000)] : [{ batchId: null, qty: 10_000 }],
    );

  it("from the pool, after two purchases raised the MRP: kept at its own price and flagged", async () => {
    const productId = await addMedicine({ openingStock: 300_000 });
    for (const mrp of [48_000, 50_000]) {
      const p = purchaseOf(productId, null, { paid: 10_000_000 }, { mrp });
      expect((await push(op("purchase.create", p.payload)))[0].status).toBe(
        "applied",
      );
    }
    const s = sale([strip(productId, null)]);
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.flags).toContain("staleMrp");
    expect(stored?.items[0]).toMatchObject({
      unitPrice: STRIP,
      listPrice: STRIP,
    });
  });

  it("from a batch whose MRP the owner raised twice: kept and flagged", async () => {
    const { productId, batchId } = await stocked();
    for (const mrp of [50_000, 52_000]) {
      const batch = await batchOf(batchId);
      const [raised] = await push(
        op("batch.update", {
          batchId,
          productId,
          changes: { mrp, mrpPer: 30 },
          reason: "printed",
          baseVersion: batch?.version,
        }),
      );
      expect(raised.status).toBe("applied");
    }
    const s = sale([strip(productId, batchId)]);
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.flags).toContain("staleMrp");
    expect(stored?.items[0]).toMatchObject({
      unitPrice: STRIP,
      listPrice: STRIP,
    });
  });

  it("a cashier's own discount below the MRP it names is still refused", async () => {
    const productId = await addMedicine({ openingStock: 300_000 });
    const s = sale([
      {
        ...strip(productId, null),
        unitPrice: STRIP - 100,
      },
    ]);
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result).toMatchObject({ status: "rejected", error: "FORBIDDEN" });
  });
});

describe("online sales (prepared on the server)", () => {
  const actor = (id: string, role: Role) => ({
    id,
    role,
    storeId,
    deviceId: "online-device",
  });

  it("allocates first expiry first, and refuses a product whose only stock has expired", async () => {
    // An online sale is dated now: fix the shop's day so the batch (07/27) stays in date.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T06:00:00Z"));
    try {
      await onlineAllocation();
    } finally {
      vi.useRealTimers();
    }
  });

  async function onlineAllocation() {
    const { productId, batchId } = await stocked();
    const saleId = randomUUID();
    const ok = await runOnlineCommand(mongo, actor(owner, "owner"), {
      operationId: randomUUID(),
      type: "sale.create",
      input: {
        id: saleId,
        lines: [line(productId, "strip", 1, [], { batches: undefined })],
        tendered: 20_000,
      },
    });
    expect(ok).toMatchObject({ ok: true, status: "applied" });
    const stored = await col("sales").findOne({ _id: saleId as never });
    expect(stored?.items[0].batches).toMatchObject([{ batchId, qty: 10_000 }]);
    expect((await batchOf(batchId))?.qty).toBe(320_000);

    // Only an expired batch (today is long past January 2026).
    const old = await stocked({ batchNo: "OLD1", expiry: "2026-01-31" });
    const refused = await runOnlineCommand(mongo, actor(owner, "owner"), {
      operationId: randomUUID(),
      type: "sale.create",
      input: {
        id: randomUUID(),
        lines: [line(old.productId, "tab", 1, [], { batches: undefined })],
        tendered: 20_000,
      },
    });
    expect(refused).toMatchObject({ ok: false, code: "EXPIRED_ONLY" });
    expect((await batchOf(old.batchId))?.qty).toBe(330_000);

    // The same sale pushed from a phone (the goods already left): kept and flagged.
    const pushed = sale([
      line(old.productId, "tab", 1, [part(old.batchId, 1000, "2026-01-31")], {
        priceRef: { batchId: old.batchId, ...MRP },
      }),
    ]);
    const [result] = await push(op("sale.create", pushed.payload));
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: pushed.id as never }))?.flags,
    ).toContain("expiredBatch");
  }
});

describe("sync of batches", () => {
  /** Counts what the code asks of each collection. */
  function watched(db: Db) {
    const asked: string[] = [];
    const proxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "collection")
          return (name: string, ...rest: unknown[]) => {
            asked.push(name);
            return (target.collection as (...a: unknown[]) => unknown)(
              name,
              ...rest,
            );
          };
        return Reflect.get(target, prop, receiver);
      },
    });
    return { db: proxy as Db, asked };
  }

  it("a grocery shop's pull never asks for batches; a pharmacy's includes them", async () => {
    const grocery = await mongo.seedStore("Grocery");
    const g = watched(mongo.db);
    const page = await handlePull(g.db, grocery, 0, undefined, "0.1.0");
    expect(g.asked).not.toContain("batches");
    expect(page.changes.batches ?? []).toEqual([]);

    const { batchId } = await stocked();
    const pharmacy = await handlePull(mongo.db, storeId, 0, 1000, "0.3.0");
    const all = [pharmacy];
    let cursor = pharmacy.cursor;
    while (all[all.length - 1].hasMore) {
      const next = await handlePull(mongo.db, storeId, cursor, 1000, "0.3.0");
      all.push(next);
      cursor = next.cursor;
    }
    expect(
      all
        .flatMap((p) => p.changes.batches ?? [])
        .some((doc) => doc.id === batchId),
    ).toBe(true);
  });

  it("turns an app from before batches away from a shop that keeps them, and only that shop", async () => {
    await stocked();
    await expect(
      handlePull(mongo.db, storeId, 0, 10, "0.2.0"),
    ).rejects.toBeInstanceOf(UpgradeRequiredError);
    const grocery = await mongo.seedStore("Grocery 2");
    await expect(
      handlePull(mongo.db, grocery, 0, 10, "0.2.0"),
    ).resolves.toBeTruthy();
  });

  it("hides what batches cost from someone who may not see costs", async () => {
    await stocked();
    const reports = await serverBatchReports(mongo.db, {
      storeId,
      canSeeCost: false,
    });
    expect(reports.value.sellable.cost).toBe(0);
    expect(reports.value.sellable.mrp).toBeGreaterThan(0);
  });
});

describe("verify-stock", () => {
  it("finds every record adding up to its movements, and mends one that does not", async () => {
    const clean = await verifyStock(mongo.db, storeId);
    expect(clean.mismatches).toEqual([]);
    expect(clean.batches).toBeGreaterThan(0);

    const { batchId } = await stocked();
    await col("batches").updateOne(
      { _id: batchId as never },
      {
        $inc: { qty: 5000, costTotal: 100 },
      },
    );
    const off = await verifyStock(mongo.db, storeId);
    expect(off.mismatches.map((m) => m.field).sort()).toEqual([
      "costTotal",
      "qty",
    ]);
    const fixed = await verifyStock(mongo.db, storeId, { fix: true });
    expect(fixed.fixed).toBeGreaterThan(0);
    expect((await verifyStock(mongo.db, storeId)).mismatches).toEqual([]);
  });
});
