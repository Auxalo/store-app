import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "@/commands/local/run";
import { setMeta } from "@/db/local/meta";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { settlementIds } from "@/lib/company-returns";
import { addDays, todayYmd } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { loadCash, loadMoney } from "@/reports/cash-local";
import {
  loadCompanyReturnBuilder,
  loadMoneyStuck,
} from "@/reports/company-returns-local";
import { loadInspection, loadLosses } from "@/reports/losses-local";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { serverCash, serverMoney } from "../cash";
import type { Viewer } from "../data/service";
import {
  serverCompanyReturns,
  serverInspection,
  serverLosses,
  serverMoneyStuck,
} from "../pharmacy-returns";
import { verifyStock } from "../verify-stock";

vi.mock("server-only", () => ({}));

/**
 * Phase 4, device against server: the phone's own handlers make the work, the real server applies
 * it, and both sides must then hold the same records and give the same answers: the cash drawer,
 * the money in and out, what is stuck with the companies, the registers and the supplier's due.
 */

let mongo: TestMongo;

beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const TZ = "Asia/Dhaka";
const TODAY = todayYmd(TZ, Date.now());
const EXPIRED = addDays(TODAY, -20);
const FAR = addDays(TODAY, 700);

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input as never);

/** A phone in a shop of its own that bought 10 boxes on credit (৳5 a tablet). */
async function shopWithStock() {
  const storeId = await mongo.seedStore("Parity Pharmacy");
  const ownerId = await mongo.seedUser(storeId, "owner");
  const d = await createDevice(mongo, storeId, "owner", ownerId);
  const product = newId();
  await run(d, "medicine.create", {
    product: {
      id: product,
      name: "Seclo 20",
      unit: "tab",
      purchasePrice: 500,
      sellingPrice: 700,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      mrp: 700,
      mrpPer: 1,
    },
    pharmacy: { catalogId: null, generic: "omeprazole", company: "Square" },
  });
  const supplier = newId();
  await run(d, "supplier.create", { id: supplier, name: "Square Depot" });
  await run(d, "purchase.create", {
    id: newId(),
    supplierId: supplier,
    supplierName: "Square Depot",
    date: TODAY,
    lines: [
      {
        productId: product,
        productName: "Seclo 20",
        unit: "box",
        factor: 30,
        qty: 10_000,
        unitCost: 15_000,
        batchNo: "S-1",
        expiry: EXPIRED,
        mrp: 700,
        mrpPer: 1,
      },
    ],
  });
  const batch = batchIdFor(
    storeId,
    product,
    batchIdentity({ batchNo: "S-1", expiry: EXPIRED }),
  );
  return { d, storeId, product, supplier, batch };
}

const sync = async (d: Device) => {
  await d.sync();
  const waiting = await d.db.outbox.toArray();
  expect(
    waiting.filter((o) => o.status !== "synced"),
    "everything was accepted",
  ).toEqual([]);
};

/** Stock, cost, balance: the same figures on both sides, and the caches add up. */
async function sameRecords(d: Device, storeId: string) {
  const server = async (name: string) =>
    mongo.db.collection(name).find({ storeId }).sort({ _id: 1 }).toArray();
  const pick = (r: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.map((k) => [k, r[k] ?? null]));
  const both = async (
    name: string,
    local: Array<Record<string, unknown>>,
    keys: string[],
  ) =>
    expect(
      local
        .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))
        .map((r) => ({ id: r.id, ...pick(r, keys) })),
      name,
    ).toEqual(
      (await server(name)).map((r) => ({ id: r._id, ...pick(r, keys) })),
    );
  const rows = async (table: { toArray(): Promise<unknown[]> }) =>
    (await table.toArray()) as Array<Record<string, unknown>>;
  await both("products", await rows(d.db.products), ["stock", "stockStatus"]);
  await both("batches", await rows(d.db.batches), [
    "qty",
    "costTotal",
    "costQty",
    "status",
    "expiry",
  ]);
  await both("suppliers", await rows(d.db.suppliers), ["balance"]);
  await both("stockMovements", await rows(d.db.stockMovements), [
    "type",
    "qtyDelta",
    "batchId",
    "costDelta",
    "refType",
    "refId",
  ]);
  await both("ledgerEntries", await rows(d.db.ledgerEntries), [
    "amount",
    "refType",
    "refId",
  ]);
  await both("returns", await rows(d.db.returns), [
    "kind",
    "refId",
    "refNo",
    "partyId",
    "total",
    "cashBack",
    "credited",
    "writeOff",
    "replacementValue",
    "replacementPurchaseId",
    "method",
    "settlement",
    "status",
  ]);
  expect((await verifyStock(mongo.db, storeId)).mismatches).toEqual([]);
}

/** Every Phase 4 report, and the money, asked on both sides. */
async function sameAnswers(d: Device, storeId: string) {
  const viewer: Viewer = { storeId, canSeeCost: true, timeZone: TZ };
  const range = { from: TODAY, to: TODAY };
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  expect(plain(await serverCash(mongo.db, storeId, TODAY, TZ))).toEqual(
    plain(await loadCash(d.db, TODAY, TZ)),
  );
  expect(plain(await serverMoney(mongo.db, storeId, range, TZ))).toEqual(
    plain(await loadMoney(d.db, range, TZ)),
  );
  expect(plain(await serverMoneyStuck(mongo.db, viewer))).toEqual(
    plain(await loadMoneyStuck(d.db, TODAY)),
  );
  expect(plain(await serverLosses(mongo.db, viewer, range))).toEqual(
    plain(await loadLosses(d.db, range, TZ)),
  );
  expect(plain(await serverInspection(mongo.db, viewer))).toEqual(
    plain(await loadInspection(d.db, TODAY)),
  );
  expect(plain(await serverCompanyReturns(mongo.db, viewer))).toEqual(
    plain(await loadCompanyReturnBuilder(d.db, { today: TODAY })),
  );
}

describe("device and server agree", () => {
  it("a company return settled in parts, then one settlement cancelled", async () => {
    const { d, storeId, product, supplier, batch } = await shopWithStock();
    const returnId = newId();
    await run(d, "purchaseReturn.create", {
      id: returnId,
      supplierId: supplier,
      settlement: "later",
      companyName: "Square",
      lines: [
        {
          itemIndex: 0,
          productId: product,
          productName: "Seclo 20",
          unit: "strip",
          factor: 10,
          qty: 20_000,
          qtyBase: 200_000,
          unitCost: 5_000,
          batchId: batch,
          reason: "expired",
        },
      ],
    });
    await sync(d);
    await sameRecords(d, storeId);
    await sameAnswers(d, storeId);

    const goods = newId();
    await run(d, "purchaseReturn.settle", {
      id: goods,
      returnId,
      credited: 10_000,
      cashBack: 12_345,
      replacement: {
        value: 33_333,
        date: TODAY,
        lines: [
          { batchNo: "N-1", tp: 5_000, freeQty: 3_000 },
          { batchNo: "N-2", tp: 4_000, freeQty: 4_000 },
        ].map((l) => ({
          ...l,
          productId: product,
          productName: "Seclo 20",
          unit: "strip",
          factor: 10,
          expiry: FAR,
          mrp: 700,
          mrpPer: 1,
        })),
      },
    });
    await run(d, "purchaseReturn.settle", {
      id: newId(),
      returnId,
      cashBack: 5_000,
      method: "bkash",
      writeOff: 1_000,
    });
    // Before the server has answered, the drawer already counts the cash that came in.
    expect((await loadCash(d.db, TODAY, TZ)).expected).toBe(12_345);
    await sync(d);
    await sameRecords(d, storeId);
    await sameAnswers(d, storeId);
    expect((await serverCash(mongo.db, storeId, TODAY, TZ)).expected).toBe(
      12_345,
    );

    await run(d, "purchaseReturn.settleVoid", { settleId: goods, reason: "x" });
    await sync(d);
    await sameRecords(d, storeId);
    await sameAnswers(d, storeId);
    expect((await serverCash(mongo.db, storeId, TODAY, TZ)).expected).toBe(0);
    const purchase = await d.db.purchases.get(settlementIds.purchase(goods));
    expect(purchase?.status).toBe("voided");
    expect((await loadMoneyStuck(d.db, TODAY)).total).toBe(94_000);
  }, 60_000);

  it("a full count, with a batch found on the shelf", async () => {
    const { d, storeId, product, batch } = await shopWithStock();
    await sync(d);
    await setMeta(d.db, "lastPullAt", Date.now());
    const found = batchIdFor(
      storeId,
      product,
      batchIdentity({ batchNo: "FOUND", expiry: FAR }),
    );
    await run(d, "stock.count", {
      id: newId(),
      asOfSyncSeq: Number(
        (await mongo.db.collection("stores").findOne({ _id: storeId as never }))
          ?.syncSeq,
      ),
      scope: "all",
      lines: [
        {
          productId: product,
          productName: "Seclo 20",
          batchId: batch,
          expected: 300_000,
          counted: 287_000,
        },
        {
          productId: product,
          productName: "Seclo 20",
          batchId: found,
          newBatch: { batchId: found, batchNo: "FOUND", expiry: FAR },
          expected: 0,
          counted: 12_000,
        },
      ],
    });
    await sync(d);
    await sameRecords(d, storeId);
    await sameAnswers(d, storeId);
    expect((await d.db.products.get(product))?.stock).toBe(299_000);
  }, 60_000);

  it("an invoice-less return: money out of the drawer, nothing on the shelf", async () => {
    const { d, storeId, product, batch } = await shopWithStock();
    await run(d, "saleReturn.create", {
      id: newId(),
      noInvoice: true,
      restock: false,
      settlement: "cash",
      notes: "no memo",
      lines: [
        {
          itemIndex: 0,
          productId: product,
          productName: "Seclo 20",
          unit: "strip",
          factor: 10,
          qty: 1_000,
          qtyBase: 10_000,
          unitPrice: 5_000,
          batches: [{ batchId: batch, qty: 10_000 }],
          discardReason: "opened",
        },
      ],
    });
    await sync(d);
    await sameRecords(d, storeId);
    await sameAnswers(d, storeId);
    expect((await serverCash(mongo.db, storeId, TODAY, TZ)).expected).toBe(
      -5_000,
    );
  }, 60_000);
});
