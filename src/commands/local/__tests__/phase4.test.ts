import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localCountSheet } from "@/data/stock-count";
import { applyServerDocs } from "@/db/local/apply-server";
import { StoreDB } from "@/db/local/db";
import { setMeta } from "@/db/local/meta";
import { settlementsOf } from "@/db/local/queries/returns";
import type { Batch, OutboxOp } from "@/db/local/types";
import { batchIdentity, batchIdFor, quarantineBatchId } from "@/lib/batches";
import { settlementIds } from "@/lib/company-returns";
import { newId } from "@/lib/ids";
import { loadCash } from "@/reports/cash-local";
import type { WireDoc } from "@/schemas/sync";
import { undoneByRemoving } from "@/sync/engine";
import { undoLocalEffects } from "@/sync/undo";
import { runCommand, runCommands } from "../run";

/**
 * Phase 4 on one device, no server (plan §8.4, §8.7, §9.1, §9.3, §9.5; §12 rows 49, 50, 53-59, 63,
 * 101): what each command writes, that a refusal from the server takes back exactly that, and that
 * unsynced work stays on top of the server's records.
 */

const STORE = "store-1";
const TZ = "Asia/Dhaka";
type Role = "owner" | "manager" | "cashier";

async function device(role: Role = "owner") {
  const db = new StoreDB(`phase4-${newId()}`);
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
const synced = (d: Device) =>
  d.db.outbox.toCollection().modify({ status: "synced" });

/** Undoes an operation as a refusal from the server does (src/sync/engine.ts). */
async function refuse(d: Device, op: OutboxOp) {
  await d.db.transaction("rw", d.db.tables, async () => {
    await d.db.outbox.update(op.seq as number, { status: "failed" });
    await undoLocalEffects(d.db, op);
    if (undoneByRemoving(op))
      await d.db.table(op.collection).delete(op.entityId);
  });
}

/** Every business record, without the counters an undo leaves moved. */
const TABLES = [
  "products",
  "batches",
  "suppliers",
  "returns",
  "purchases",
  "purchaseItems",
  "stockMovements",
  "ledgerEntries",
] as const;
async function state(d: Device) {
  const out: Record<string, unknown[]> = {};
  for (const name of TABLES)
    out[name] = (await d.db.table(name).toArray())
      .map(({ version: _v, updatedAt: _u, status, ...rest }) =>
        // (A field an undo cleared is stored as undefined; no status means active.)
        JSON.parse(
          JSON.stringify(status === "active" ? rest : { ...rest, status }),
        ),
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  return out;
}

afterEach(() => {
  vi.useRealTimers();
});
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};
const BOUGHT = "2026-12-01T06:00:00Z";
/** After BX-2307A (expiry 2027-07-31) expired. */
const EXPIRED = "2027-08-05T06:00:00Z";

async function medicine(d: Device, name = "Product B", trackBatch = true) {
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
    trackBatch,
    openingStock: 0,
    openingMovementId: newId(),
  });
  return id;
}
const batchIdOf = (productId: string, batchNo: string, expiry: string) =>
  batchIdFor(STORE, productId, batchIdentity({ batchNo, expiry }));
const bxId = (productId: string) =>
  batchIdOf(productId, "BX-2307A", "2027-07-31");

/** The §7.2 invoice on credit: 330 tablets, ৳3,748.50 owed. */
async function shop(role: Role = "owner") {
  at(BOUGHT);
  const d = await device(role);
  const product = await medicine(d);
  const supplier = newId();
  await run(d, "supplier.create", { id: supplier, name: "Square" });
  const purchase = newId();
  await run(d, "purchase.create", {
    id: purchase,
    supplierId: supplier,
    date: "2026-12-01",
    lines: [
      {
        productId: product,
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
    paid: 0,
  });
  return { d, product, supplier, purchase };
}
type Shop = Awaited<ReturnType<typeof shop>>;

/** 10 strips (100 tablets, worth 113 591) to the company, money later. */
async function companyReturn(s: Shop, extra: Record<string, unknown> = {}) {
  const id = newId();
  await run(s.d, "purchaseReturn.create", {
    id,
    supplierId: s.supplier,
    settlement: "later",
    repName: "Karim",
    slipNo: "SL-9",
    companyId: "c1",
    companyName: "Square",
    lines: [
      {
        itemIndex: 0,
        productId: s.product,
        productName: "Product B",
        unit: "strip",
        factor: 10,
        qty: 10_000,
        qtyBase: 100_000,
        unitCost: 0,
        batchId: bxId(s.product),
        reason: "expired",
      },
    ],
    ...extra,
  });
  return id;
}
/** round(374 850 × 100 / 330) */
const CLAIM = 113_591;

const sale = (
  id: string,
  productId: string,
  tabs: number,
  extra: Record<string, unknown> = {},
) => ({
  id,
  lines: [
    {
      productId,
      productName: "Product B",
      unit: "tab",
      qty: tabs * 1000,
      factor: 1,
      listPrice: 1_516,
      unitPrice: 1_516,
      unitCost: 0,
      discount: 0,
    },
  ],
  tendered: 100_000_000,
  ...extra,
});

describe("company return and its settlements (plan §9.3)", () => {
  it("row 53: goods leave at batch cost with no money, then credit comes off the due", async () => {
    const s = await shop();
    at(EXPIRED);
    const ret = await companyReturn(s);
    const { db } = s.d;
    expect(await db.returns.get(ret)).toMatchObject({
      settlement: "later",
      total: CLAIM,
      cashBack: 0,
      credited: 0,
      repName: "Karim",
      slipNo: "SL-9",
      companyId: "c1",
    });
    expect(await db.batches.get(bxId(s.product))).toMatchObject({
      qty: 230_000,
      costTotal: 374_850 - CLAIM,
      costQty: 230_000,
    });
    expect((await db.products.get(s.product))?.stock).toBe(230_000);
    // Nothing owed changes until it is settled.
    expect((await db.suppliers.get(s.supplier))?.balance).toBe(374_850);

    const settle = newId();
    await run(s.d, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      credited: CLAIM,
    });
    expect((await db.suppliers.get(s.supplier))?.balance).toBe(374_850 - CLAIM);
    expect(await db.ledgerEntries.get(`${settle}:l`)).toMatchObject({
      amountDelta: -CLAIM,
    });
    expect(await settlementsOf(db, ret)).toMatchObject([
      { id: settle, kind: "settlement", credited: CLAIM, total: CLAIM },
    ]);
  });

  it("row 54: replacement goods come in at the claim, spread by TP, with nothing owed", async () => {
    const s = await shop();
    const other = await medicine(s.d, "Product C");
    at(EXPIRED);
    const ret = await companyReturn(s);
    const settle = newId();
    const line = (productId: string, batchNo: string, tp: number) => ({
      productId,
      productName: "x",
      unit: "strip",
      factor: 10,
      freeQty: 5_000,
      tp,
      batchNo,
      expiry: "2029-01-31",
    });
    await run(s.d, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      replacement: {
        value: 90_000,
        date: "2027-08-05",
        lines: [line(s.product, "N1", 10_000), line(other, "N2", 20_000)],
      },
    });
    const { db } = s.d;
    // TP 1 : 2, so the claim is split 30 000 : 60 000.
    expect(
      await db.batches.get(batchIdOf(s.product, "N1", "2029-01-31")),
    ).toMatchObject({ qty: 50_000, costTotal: 30_000, costQty: 50_000 });
    expect(
      await db.batches.get(batchIdOf(other, "N2", "2029-01-31")),
    ).toMatchObject({ qty: 50_000, costTotal: 60_000, costQty: 50_000 });
    expect((await db.products.get(other))?.stock).toBe(50_000);
    expect(
      await db.purchases.get(settlementIds.purchase(settle)),
    ).toMatchObject({ total: 0, due: 0, replacementFor: ret });
    expect((await db.suppliers.get(s.supplier))?.balance).toBe(374_850);
    // The replacement purchase is cancelled through its settlement only.
    await expect(
      run(s.d, "purchase.void", {
        purchaseId: settlementIds.purchase(settle),
        reason: "x",
      }),
    ).rejects.toThrow(/REPLACEMENT_PURCHASE/);
  });

  it("rows 55, 56: any amount may be credited, and the rest written off", async () => {
    const s = await shop();
    at(EXPIRED);
    const ret = await companyReturn(s);
    await run(s.d, "purchaseReturn.settle", {
      id: newId(),
      returnId: ret,
      credited: 90_000,
      writeOff: CLAIM - 90_000,
    });
    expect((await s.d.db.suppliers.get(s.supplier))?.balance).toBe(
      374_850 - 90_000,
    );
    const refused = await companyReturn(s);
    await run(s.d, "purchaseReturn.settle", {
      id: newId(),
      returnId: refused,
      writeOff: CLAIM,
    });
    // A write-off moves no money.
    expect((await s.d.db.suppliers.get(s.supplier))?.balance).toBe(
      374_850 - 90_000,
    );
    const { inflow } = await loadCash(s.d.db, "2027-08-05", TZ).then((c) => ({
      inflow: JSON.stringify(c),
    }));
    expect(inflow).not.toContain(String(CLAIM));
  });

  it("a cancelled settlement restores the due and takes its goods back out", async () => {
    const s = await shop();
    at(EXPIRED);
    const ret = await companyReturn(s);
    const before = await state(s.d);
    const settle = newId();
    await run(s.d, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      credited: 50_000,
      cashBack: 10_000,
      replacement: {
        value: 30_000,
        date: "2027-08-05",
        lines: [
          {
            productId: s.product,
            productName: "Product B",
            unit: "strip",
            factor: 10,
            freeQty: 5_000,
            batchNo: "N1",
            expiry: "2029-01-31",
          },
        ],
      },
    });
    const settled = await state(s.d);
    // The return may not be cancelled under its settlement.
    await expect(
      run(s.d, "return.void", { id: ret, reason: "x" }),
    ).rejects.toThrow(/HAS_SETTLEMENTS/);

    await run(s.d, "purchaseReturn.settleVoid", {
      settleId: settle,
      reason: "wrong amount",
    });
    const { db } = s.d;
    expect((await db.suppliers.get(s.supplier))?.balance).toBe(374_850);
    expect((await db.products.get(s.product))?.stock).toBe(230_000);
    expect(
      await db.batches.get(batchIdOf(s.product, "N1", "2029-01-31")),
    ).toMatchObject({ qty: 0, costTotal: 0 });
    expect(
      await db.purchases.get(settlementIds.purchase(settle)),
    ).toMatchObject({ status: "voided" });
    expect((await settlementsOf(db, ret))[0].status).toBe("voided");

    // Refused by the server: the settlement stands again, then goes too when it is refused.
    await refuse(s.d, await lastOp(s.d));
    expect(await state(s.d)).toEqual(settled);
    const op = (await db.outbox.toArray()).find(
      (o) => o.type === "purchaseReturn.settle",
    ) as OutboxOp;
    await refuse(s.d, op);
    expect(await state(s.d)).toEqual(before);
  });

  it("keeps unsynced settlements on top of the server's records", async () => {
    const s = await shop();
    at(EXPIRED);
    const ret = await companyReturn(s);
    await synced(s.d);
    const { db } = s.d;
    const server = {
      suppliers: await db.suppliers.get(s.supplier),
      products: await db.products.get(s.product),
    };
    const replay = async () => {
      const mine = {
        balance: (await db.suppliers.get(s.supplier))?.balance,
        stock: (await db.products.get(s.product))?.stock,
      };
      await db.transaction("rw", db.tables, async () => {
        await applyServerDocs(db, "suppliers", [
          { ...server.suppliers, syncSeq: 1 } as unknown as WireDoc,
        ]);
        await applyServerDocs(db, "products", [
          { ...server.products, syncSeq: 2 } as unknown as WireDoc,
        ]);
      });
      expect({
        balance: (await db.suppliers.get(s.supplier))?.balance,
        stock: (await db.products.get(s.product))?.stock,
      }).toEqual(mine);
      return mine;
    };
    const settle = newId();
    await run(s.d, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      credited: 50_000,
      replacement: {
        value: 30_000,
        date: "2027-08-05",
        lines: [
          {
            productId: s.product,
            productName: "Product B",
            unit: "strip",
            factor: 10,
            freeQty: 5_000,
            batchNo: "N1",
            expiry: "2029-01-31",
          },
        ],
      },
    });
    expect(await replay()).toEqual({ balance: 324_850, stock: 280_000 });
    await run(s.d, "purchaseReturn.settleVoid", { settleId: settle });
    expect(await replay()).toEqual({ balance: 374_850, stock: 230_000 });

    // The server confirmed the settlement but not its cancellation yet.
    const op = (await db.outbox.toArray()).find(
      (o) => o.type === "purchaseReturn.settle",
    ) as OutboxOp;
    await db.outbox.update(op.seq as number, { status: "synced" });
    const stored = await db.returns.get(settle);
    await db.transaction("rw", db.tables, () =>
      applyServerDocs(db, "returns", [
        {
          ...stored,
          status: "active",
          voidedAt: undefined,
          syncSeq: 3,
        } as unknown as WireDoc,
      ]),
    );
    expect((await db.returns.get(settle))?.status).toBe("voided");
  });

  it("refuses a settlement of a return that is not waiting for one, and a cashier's", async () => {
    const s = await shop();
    at(EXPIRED);
    const credited = await companyReturn(s, { settlement: "credit" });
    const settle = (d: Device, returnId: string) =>
      run(d, "purchaseReturn.settle", { id: newId(), returnId, credited: 1 });
    await expect(settle(s.d, credited)).rejects.toThrow(/NOT_LATER/);
    await expect(settle(s.d, newId())).rejects.toThrow();
    const later = await companyReturn(s);
    await expect(settle(as(s.d, "cashier"), later)).rejects.toThrow();
    await run(s.d, "return.void", { id: later, reason: "x" });
    await expect(settle(s.d, later)).rejects.toThrow(/RETURN_VOIDED/);
  });

  it("row 59: a return against its purchase may leave from the quarantine twin", async () => {
    const s = await shop();
    at(EXPIRED);
    const twin = quarantineBatchId(STORE, s.product, bxId(s.product));
    const from = (await s.d.db.batches.get(bxId(s.product))) as Batch;
    await run(s.d, "batch.transfer", {
      id: newId(),
      productId: s.product,
      fromBatchId: from.id,
      toBatchId: twin,
      qty: 100_000,
      newBatch: {
        batchId: twin,
        batchNo: from.batchNo,
        expiry: from.expiry,
        status: "quarantined",
        quarantineOf: from.id,
      },
    });
    await run(s.d, "purchaseReturn.create", {
      id: newId(),
      purchaseId: s.purchase,
      settlement: "later",
      lines: [
        {
          itemIndex: 0,
          productId: s.product,
          productName: "Product B",
          unit: "strip",
          factor: 10,
          qty: 10_000,
          qtyBase: 100_000,
          unitCost: 0,
          batchId: twin,
          reason: "expired",
        },
      ],
    });
    expect((await s.d.db.batches.get(twin))?.qty).toBe(0);
    expect((await s.d.db.batches.get(from.id))?.qty).toBe(230_000);
  });
});

describe("the counter (plan §8.4, §8.7, §9.1)", () => {
  it("row 49: an invoice-less return is a manager's, at batch cost, never restocked", async () => {
    const s = await shop();
    const input = () => ({
      id: newId(),
      noInvoice: true,
      restock: false,
      notes: "bought elsewhere",
      lines: [
        {
          itemIndex: 0,
          productId: s.product,
          productName: "Product B",
          unit: "strip",
          factor: 10,
          qty: 1_000,
          qtyBase: 10_000,
          unitPrice: 99_999,
          batches: [{ batchId: bxId(s.product), qty: 10_000 }],
        },
      ],
    });
    await expect(
      run(as(s.d, "cashier"), "saleReturn.create", input()),
    ).rejects.toThrow();
    const before = await state(s.d);
    const made = input();
    await run(as(s.d, "manager"), "saleReturn.create", made);
    const doc = await s.d.db.returns.get(made.id);
    // 374 850 / 330 × 10, not what the screen sent.
    expect(doc).toMatchObject({
      noInvoice: true,
      total: 11_359,
      cashBack: 11_359,
      restock: false,
      lines: [{ restock: false, discardReason: "no_invoice" }],
    });
    const after = await state(s.d);
    expect({ ...after, returns: [] }).toEqual({ ...before, returns: [] });
  });

  it("row 50: an exchange saves the return and the sale together, or neither", async () => {
    const s = await shop();
    const sold = newId();
    await run(s.d, "sale.create", sale(sold, s.product, 10));
    const calls = (tabs: number) => {
      const ret = newId();
      const next = newId();
      return {
        ret,
        next,
        list: [
          {
            type: "saleReturn.create" as const,
            input: {
              id: ret,
              saleId: sold,
              exchangeSaleId: next,
              lines: [
                {
                  itemIndex: 0,
                  productId: s.product,
                  productName: "Product B",
                  unit: "tab",
                  qty: tabs * 1000,
                  factor: 1,
                  qtyBase: tabs * 1000,
                  unitPrice: 1_516,
                },
              ],
            },
          },
          {
            type: "sale.create" as const,
            input: sale(next, s.product, 5, { exchangeOf: ret }),
          },
        ],
      };
    };
    const ok = calls(4);
    const results = await runCommands(s.d.db, s.d.ctx, ok.list);
    expect(results).toHaveLength(2);
    expect((await s.d.db.returns.get(ok.ret))?.exchangeSaleId).toBe(ok.next);
    expect((await s.d.db.sales.get(ok.next))?.exchangeOf).toBe(ok.ret);
    expect((await s.d.db.products.get(s.product))?.stock).toBe(319_000);

    // The second step fails (the sale's id is taken): the return is not saved either.
    const bad = calls(1);
    const outbox = await s.d.db.outbox.count();
    await expect(
      runCommands(s.d.db, s.d.ctx, [
        bad.list[0],
        { type: "sale.create", input: sale(sold, s.product, 5) },
      ]),
    ).rejects.toThrow();
    expect(await s.d.db.returns.get(bad.ret)).toBeUndefined();
    expect(await s.d.db.outbox.count()).toBe(outbox);
    expect((await s.d.db.products.get(s.product))?.stock).toBe(319_000);
  });

  it("row 101: a manager sets a clearance only on near-expiry stock", async () => {
    const s = await shop();
    const set = (d: Device, clearance: unknown) =>
      run(d, "batch.update", {
        productId: s.product,
        batchId: bxId(s.product),
        changes: { clearance },
      });
    const manager = as(s.d, "manager");
    // Eight months left.
    await expect(
      set(manager, { bp: 1_000, until: "2027-01-31" }),
    ).rejects.toThrow(/CLEARANCE/);
    at("2027-07-01T06:00:00Z");
    await expect(
      set(as(s.d, "cashier"), { bp: 1_000, until: "2027-07-20" }),
    ).rejects.toThrow();
    await set(manager, { bp: 1_000, until: "2027-07-20" });
    expect((await s.d.db.batches.get(bxId(s.product)))?.clearance).toEqual({
      bp: 1_000,
      until: "2027-07-20",
    });
  });

  it("row 101: a cashier's sale under the clearance needs no PIN, more than it does", async () => {
    const s = await shop();
    await run(s.d, "setting.set", {
      key: "store.businessType",
      value: "pharmacy",
    });
    at("2027-07-01T06:00:00Z");
    await run(as(s.d, "manager"), "batch.update", {
      productId: s.product,
      batchId: bxId(s.product),
      changes: { clearance: { bp: 3_000, until: "2027-07-20" } },
    });
    const cashier = as(s.d, "cashier");
    // 10 tablets at 1 516, `bp` off, said to be the batch's clearance.
    const sell = (bp: number, clearanceBp?: number) => {
      const bill = sale(newId(), s.product, 10);
      return run(cashier, "sale.create", {
        ...bill,
        lines: bill.lines.map((l) => ({
          ...l,
          discount: Math.round((15_160 * bp) / 10_000),
          batches: [{ batchId: bxId(s.product), qty: 10_000 }],
          ...(clearanceBp ? { clearanceBp } : {}),
        })),
      });
    };
    // 30% is above the cashier's 10%: only as the clearance.
    await expect(sell(3_000)).rejects.toThrow(/DISCOUNT_CAP/);
    await sell(3_000, 3_000);
    const [kept] = await s.d.db.saleItems.toArray();
    expect(kept.clearanceBp).toBe(3_000);
    // Saying a bigger one does not make it one.
    await expect(sell(5_000, 5_000)).rejects.toThrow(/DISCOUNT_CAP/);
    // Over: the day after its last day the same sale needs a manager again.
    at("2027-07-21T06:00:00Z");
    await expect(sell(3_000, 3_000)).rejects.toThrow(/DISCOUNT_CAP/);
  });

  it("remembers the day a batch was set aside, and forgets it when it is put back", async () => {
    const s = await shop();
    const set = (status: string) =>
      run(s.d, "batch.update", {
        productId: s.product,
        batchId: bxId(s.product),
        changes: { status },
      });
    at("2027-07-01T06:00:00Z");
    await set("quarantined");
    const read = () => s.d.db.batches.get(bxId(s.product));
    expect((await read())?.quarantinedAt).toBe("2027-07-01T06:00:00.000Z");
    at("2027-07-02T06:00:00Z");
    await set("recalled");
    expect((await read())?.quarantinedAt).toBe("2027-07-01T06:00:00.000Z");
    await set("active");
    expect((await read())?.quarantinedAt).toBeNull();
  });
});

describe("stock count (plan §9.5, row 63)", () => {
  /** A device that just synced everything. */
  async function ready(s: Shop) {
    await synced(s.d);
    await setMeta(s.d.db, "lastPullAt", Date.now());
    await setMeta(s.d.db, "cursor", 5);
    await s.d.db.stockMovements.toCollection().modify({ syncSeq: 5 });
  }

  it("needs an empty outbox, a fresh download and a connection", async () => {
    const s = await shop();
    const count = () =>
      run(s.d, "stock.count", {
        id: newId(),
        asOfSyncSeq: 0,
        lines: [
          {
            productId: s.product,
            batchId: bxId(s.product),
            expected: 330_000,
            counted: 320_000,
          },
        ],
      });
    await expect(count()).rejects.toThrow(/COUNT_OUTBOX/);
    await synced(s.d);
    await expect(count()).rejects.toThrow(/COUNT_STALE_PULL/);
    await setMeta(s.d.db, "lastPullAt", Date.now() - 121_000);
    await expect(count()).rejects.toThrow(/COUNT_STALE_PULL/);
    await setMeta(s.d.db, "lastPullAt", Date.now());
    vi.stubGlobal("navigator", { onLine: false });
    try {
      await expect(count()).rejects.toThrow(/COUNT_OFFLINE/);
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(
      runCommand(s.d.db, as(s.d, "cashier").ctx, "stock.count", {}),
    ).rejects.toThrow();
  });

  it("writes only the differences, creates a found batch, and a refusal takes it all back", async () => {
    const s = await shop();
    const pool = await medicine(s.d, "Loose", false);
    await ready(s);
    const sheet = await localCountSheet(s.d.db, { kind: "all" });
    expect(sheet.products.map((p) => p.lines.map((l) => l.expected))).toEqual([
      [0],
      [330_000],
    ]);
    const before = await state(s.d);
    const found = batchIdOf(s.product, "F1", "2028-01-31");
    const id = newId();
    await run(s.d, "stock.count", {
      id,
      asOfSyncSeq: sheet.asOfSyncSeq,
      lines: [
        {
          productId: s.product,
          batchId: bxId(s.product),
          expected: 330_000,
          counted: 297_000,
        },
        {
          productId: s.product,
          batchId: found,
          newBatch: { batchId: found, batchNo: "F1", expiry: "2028-01-31" },
          expected: 0,
          counted: 5_000,
        },
        { productId: pool, batchId: null, expected: 0, counted: 0 },
      ],
    });
    const { db } = s.d;
    expect(await db.batches.get(bxId(s.product))).toMatchObject({
      qty: 297_000,
      // Missing stock leaves at the batch's average: a tenth of it.
      costTotal: 374_850 - 37_485,
    });
    expect((await db.batches.get(found))?.qty).toBe(5_000);
    expect((await db.products.get(s.product))?.stock).toBe(302_000);
    const moves = await db.stockMovements.where("id").startsWith(id).toArray();
    expect(moves.map((m) => [m.id, m.type, m.reason, m.qtyDelta])).toEqual([
      [`${id}:m0`, "correction", "count", -33_000],
      [`${id}:m1`, "correction", "count", 5_000],
    ]);
    // No sheet while this count is still to be sent: its own difference has no position yet.
    await expect(localCountSheet(db, { kind: "all" })).rejects.toThrow(
      /COUNT_OUTBOX/,
    );
    await ready(s);
    // Counted again within 24 hours: flagged on the next sheet.
    const again = await localCountSheet(db, { kind: "all" });
    expect(
      again.products.flatMap((p) => p.lines.map((l) => l.recounted)),
    ).toEqual([false, true, true]);

    await refuse(s.d, await lastOp(s.d));
    expect(await state(s.d)).toEqual(before);
  });

  it("counts against the figures as of its download, whatever arrived since", async () => {
    const s = await shop();
    await ready(s);
    const { db } = s.d;
    // Another device's sale of 20 arrives (syncSeq 7) while the shelf (figures as of 5) is counted.
    const batch = (await db.batches.get(bxId(s.product))) as Batch;
    await db.batches.update(batch.id, { qty: 310_000 });
    await db.products.update(s.product, { stock: 310_000 });
    const [move] = await db.stockMovements.toArray();
    await db.stockMovements.add({
      ...move,
      id: "other:m0",
      type: "sale",
      qtyDelta: -20_000,
      syncSeq: 7,
    });
    await run(s.d, "stock.count", {
      id: newId(),
      asOfSyncSeq: 5,
      lines: [
        {
          productId: s.product,
          batchId: batch.id,
          expected: 330_000,
          counted: 329_000,
        },
      ],
    });
    // One tablet missing, and the 20 sold: 309, not 329.
    expect((await db.batches.get(batch.id))?.qty).toBe(309_000);
    expect((await db.products.get(s.product))?.stock).toBe(309_000);
  });

  it("stays on top of the server's product until it is confirmed", async () => {
    const s = await shop();
    await ready(s);
    const { db } = s.d;
    const server = await db.products.get(s.product);
    await run(s.d, "stock.count", {
      id: newId(),
      asOfSyncSeq: 5,
      lines: [
        {
          productId: s.product,
          batchId: bxId(s.product),
          expected: 330_000,
          counted: 300_000,
        },
      ],
    });
    await db.transaction("rw", db.tables, () =>
      applyServerDocs(db, "products", [
        { ...server, stock: 325_000, syncSeq: 9 } as unknown as WireDoc,
      ]),
    );
    expect((await db.products.get(s.product))?.stock).toBe(295_000);
  });
});
