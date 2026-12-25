import "fake-indexeddb/auto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { runCommand, runCommands } from "@/commands/local/run";
import { freshLocalSheet } from "@/data/count-fresh";
import { localList, localRecord } from "@/data/local";
import { parseListParams } from "@/data/spec";
import { localCountSheet } from "@/data/stock-count";
import { getMeta } from "@/db/local/meta";
import { CatalogDB } from "@/features/pharmacy/catalog/db";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { settlementIds } from "@/lib/company-returns";
import { AUDIT_SETTING } from "@/lib/constants";
import { newId } from "@/lib/ids";
import { loadCash } from "@/reports/cash-local";
import {
  loadCompanyReturnBuilder,
  loadMoneyStuck,
} from "@/reports/company-returns-local";
import { loadInspection, loadLosses } from "@/reports/losses-local";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { pushAll, syncOnce } from "../engine";

vi.mock("server-only", () => ({}));

/**
 * Phase 4 end to end: the device's own commands, the real server behind them, and the same answer
 * from both (plan §9.3, §9.5, §10; §12 rows 53-59, 63, 104).
 */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

const TZ = "Asia/Dhaka";
const DAY = "2027-08-05";

beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});
beforeEach(async () => {
  storeId = await mongo.seedStore("Returns pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
});
afterEach(() => {
  vi.useRealTimers();
});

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
const viewer = () => ({ storeId, canSeeCost: true, timeZone: TZ });
const noneFailed = async (d: Device) =>
  expect(
    (await d.db.outbox.toArray())
      .filter((o) => o.status !== "synced")
      .map((o) => [o.type, o.status, o.lastError]),
  ).toEqual([]);

const batchOf = (productId: string, batchNo: string, expiry: string) =>
  batchIdFor(storeId, productId, batchIdentity({ batchNo, expiry }));
const bxId = (productId: string) => batchOf(productId, "BX1", "2027-07-31");

/** 300 tablets bought on credit for ৳3,000 (1 000 poisha each). */
async function shop(d: Device, company = "Square") {
  at("2026-12-01T06:00:00Z");
  const product = newId();
  await run(d, "medicine.create", {
    product: {
      id: product,
      name: `${company} tablet`,
      unit: "tab",
      purchasePrice: 1_000,
      sellingPrice: 1_500,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      mrp: 45_000,
      mrpPer: 30,
      trackBatch: true,
      sku: `SKU${newId().slice(-8)}`,
    },
    pharmacy: { catalogId: null, company },
  });
  const supplier = newId();
  await run(d, "supplier.create", { id: supplier, name: `${company} rep` });
  await run(d, "purchase.create", {
    id: newId(),
    supplierId: supplier,
    date: "2026-12-01",
    lines: [
      {
        productId: product,
        productName: "Tablet",
        unit: "box",
        factor: 30,
        qty: 10_000,
        unitCost: 30_000,
        batchNo: "BX1",
        expiry: "2027-07-31",
        mrp: 45_000,
        mrpPer: 30,
      },
    ],
    paid: 0,
  });
  return { product, supplier };
}

async function companyReturn(
  d: Device,
  s: { product: string; supplier: string },
  strips: number,
) {
  const id = newId();
  await run(d, "purchaseReturn.create", {
    id,
    supplierId: s.supplier,
    settlement: "later",
    companyName: "Square",
    lines: [
      {
        itemIndex: 0,
        productId: s.product,
        productName: "Tablet",
        unit: "strip",
        factor: 10,
        qty: strips * 1000,
        qtyBase: strips * 10_000,
        unitCost: 0,
        batchId: bxId(s.product),
        reason: "expired",
      },
    ],
  });
  return id;
}

const sellTabs = (productId: string, tabs: number) => ({
  id: newId(),
  lines: [
    {
      productId,
      productName: "Tablet",
      unit: "tab",
      qty: tabs * 1000,
      factor: 1,
      listPrice: 1_500,
      unitPrice: 1_500,
      unitCost: 0,
      discount: 0,
    },
  ],
  tendered: 100_000_000,
});

/** The batch, product and supplier are the same on the device as on the server. */
async function agree(
  d: Device,
  ids: { products: string[]; batches: string[]; suppliers: string[] },
) {
  const pick = (r: unknown, keys: string[]) =>
    Object.fromEntries(
      keys.map((k) => [k, (r as Record<string, unknown> | null)?.[k] ?? null]),
    );
  const check = async (table: string, list: string[], keys: string[]) => {
    for (const id of list)
      expect(pick(await d.db.table(table).get(id), keys), table).toEqual(
        pick(await serverDoc(table, id), keys),
      );
  };
  await check("products", ids.products, ["stock", "stockStatus"]);
  await check("batches", ids.batches, [
    "qty",
    "costTotal",
    "costQty",
    "status",
  ]);
  await check("suppliers", ids.suppliers, ["balance"]);
}

describe("company returns, device and server", () => {
  it("a cash settlement is in both drawers the same, and its cancellation takes it out", async () => {
    const { serverCash } = await import("@/server/cash");
    const a = await phone();
    const s = await shop(a);
    at(`${DAY}T06:00:00Z`);
    const ret = await companyReturn(a, s, 10);
    const drawers = async (day: string) => {
      const mine = await loadCash(a.db, day, TZ);
      const theirs = await serverCash(mongo.db, storeId, day, TZ);
      expect(theirs).toEqual(mine);
      return mine;
    };
    await a.sync();
    // Goods out now, money later: nothing in the drawer.
    expect((await drawers(DAY)).flow.supplierRefunds).toBe(0);

    const cash = newId();
    await run(a, "purchaseReturn.settle", {
      id: cash,
      returnId: ret,
      cashBack: 40_000,
      credited: 20_000,
    });
    // Paid by bKash: money in, but not in the drawer.
    await run(a, "purchaseReturn.settle", {
      id: newId(),
      returnId: ret,
      cashBack: 15_000,
      method: "bkash",
    });
    await a.sync();
    await noneFailed(a);
    expect((await drawers(DAY)).flow.supplierRefunds).toBe(40_000);
    expect(await serverDoc("suppliers", s.supplier)).toMatchObject({
      balance: 280_000,
    });

    at("2027-08-06T06:00:00Z");
    await run(a, "purchaseReturn.settleVoid", { settleId: cash, reason: "x" });
    await a.sync();
    await noneFailed(a);
    // The day it came in stays as it was; it goes out on the day it is cancelled.
    expect((await drawers(DAY)).flow.supplierRefunds).toBe(40_000);
    await drawers("2027-08-06");
    expect((await loadCash(a.db, "2027-08-06", TZ)).flow).not.toEqual(
      (await loadCash(a.db, "2027-08-07", TZ)).flow,
    );
    await agree(a, {
      products: [s.product],
      batches: [bxId(s.product)],
      suppliers: [s.supplier],
    });
    expect(await serverDoc("suppliers", s.supplier)).toMatchObject({
      balance: 300_000,
    });
  }, 60_000);

  it("replacement goods and their cancellation agree on every record, on a second device too", async () => {
    const a = await phone();
    const s = await shop(a);
    at(`${DAY}T06:00:00Z`);
    const ret = await companyReturn(a, s, 10);
    const settle = newId();
    const line = (batchNo: string, tp: number) => ({
      productId: s.product,
      productName: "Tablet",
      unit: "strip",
      factor: 10,
      freeQty: 3_000,
      tp,
      batchNo,
      expiry: "2029-01-31",
    });
    await run(a, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      // 100 000 over TP 1 : 2 does not divide: the shares still add up to it.
      replacement: {
        value: 100_000,
        date: DAY,
        lines: [line("N1", 5_000), line("N2", 10_000)],
      },
    });
    await a.sync();
    await noneFailed(a);
    const news = ["N1", "N2"].map((n) => batchOf(s.product, n, "2029-01-31"));
    const all = {
      products: [s.product],
      batches: [bxId(s.product), ...news],
      suppliers: [s.supplier],
    };
    await agree(a, all);
    const [n1, n2] = await Promise.all(
      news.map((id) => serverDoc("batches", id)),
    );
    expect([n1?.costTotal, n2?.costTotal]).toEqual([33_333, 66_667]);
    expect(await serverDoc("suppliers", s.supplier)).toMatchObject({
      balance: 300_000,
    });
    expect(
      await serverDoc("purchases", settlementIds.purchase(settle)),
    ).toMatchObject({ total: 0, due: 0 });

    const b = await phone();
    await b.sync();
    await agree(b, all);

    await run(a, "purchaseReturn.settleVoid", { settleId: settle });
    await a.sync();
    await b.sync();
    await noneFailed(a);
    await agree(a, all);
    await agree(b, all);
    expect((await b.db.batches.get(news[0]))?.qty).toBe(0);
    expect(
      (await b.db.purchases.get(settlementIds.purchase(settle)))?.status,
    ).toBe("voided");
  }, 60_000);

  it("the builder, money stuck, losses and inspection are the same from both", async () => {
    const {
      serverCompanyReturns,
      serverInspection,
      serverLosses,
      serverMoneyStuck,
    } = await import("@/server/pharmacy-returns");
    const a = await phone();
    const s = await shop(a);
    const other = await shop(a, "Beximco");
    at(`${DAY}T06:00:00Z`);
    const ret = await companyReturn(a, s, 10);
    await run(a, "purchaseReturn.settle", {
      id: newId(),
      returnId: ret,
      credited: 30_000,
    });
    const settled = await companyReturn(a, s, 1);
    await run(a, "purchaseReturn.settle", {
      id: newId(),
      returnId: settled,
      writeOff: 10_000,
    });
    const adjust = newId();
    await run(a, "stock.adjust", {
      id: adjust,
      movementId: `${adjust}:m0`,
      productId: other.product,
      type: "damage",
      qtyDelta: -5_000,
      batchId: bxId(other.product),
      reason: "damaged",
      note: "",
    });
    at("2027-10-01T06:00:00Z");
    await a.sync();
    await noneFailed(a);

    const catalogDb = new CatalogDB(`catalog-${newId()}`);
    const builder = await loadCompanyReturnBuilder(a.db, { catalogDb });
    expect(await serverCompanyReturns(mongo.db, viewer())).toEqual(builder);
    // Two companies the shop only typed the name of: each its own group.
    expect(builder.groups.map((g) => g.companyName).sort()).toEqual([
      "Beximco",
      "Square",
    ]);
    expect(new Set(builder.groups.map((g) => g.key)).size).toBe(2);
    // Row 58: 295 tablets left are suggested as 29 whole strips.
    const loose = builder.groups.find((g) => g.companyName === "Beximco");
    expect(loose?.lines[0]).toMatchObject({
      batchQty: 295_000,
      suggestedStrips: 29,
      suggestedQtyBase: 290_000,
    });

    const stuck = await loadMoneyStuck(a.db);
    expect(await serverMoneyStuck(mongo.db, viewer())).toEqual(stuck);
    // Only the return not settled yet, less what was: 100 000 − 30 000.
    expect(JSON.stringify(stuck)).toContain("70000");
    expect(JSON.stringify(stuck)).not.toContain(settled);

    const range = { from: DAY, to: DAY };
    const losses = await loadLosses(a.db, range, TZ);
    expect(await serverLosses(mongo.db, viewer(), range)).toEqual(losses);
    expect(losses.totals).toEqual({
      writeOff: { value: 5_000, count: 1 },
      discard: { value: 0, count: 0 },
      companyReturn: { value: 110_000, count: 2 },
    });
    expect(losses.rows.every((r) => r.batchNo === "BX1")).toBe(true);

    const inspection = await loadInspection(a.db);
    expect(await serverInspection(mongo.db, viewer())).toEqual(inspection);
    expect(inspection.rows.map((r) => r.qtyBase).sort()).toEqual([
      190_000, 295_000,
    ]);
  }, 60_000);

  it("settlements stay out of the returns list and come with their return", async () => {
    const { getRecord, listResource } = await import("@/server/data/service");
    const a = await phone();
    const s = await shop(a);
    at(`${DAY}T06:00:00Z`);
    const ret = await companyReturn(a, s, 10);
    const [first, second] = [newId(), newId()];
    await run(a, "purchaseReturn.settle", {
      id: first,
      returnId: ret,
      credited: 1_000,
    });
    await run(a, "purchaseReturn.settle", {
      id: second,
      returnId: ret,
      writeOff: 2_000,
    });
    await run(a, "purchaseReturn.settleVoid", { settleId: first });
    await a.sync();
    await noneFailed(a);
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{}, [ret]],
      [{ kind: "purchase" }, [ret]],
      [{ laterOnly: true }, [ret]],
      [{ kind: "sale" }, []],
      [{ kind: "settlement" }, [first, second]],
      [{ kind: "settlement", refId: ret }, [first, second]],
      [{ kind: "settlement", refId: "none" }, []],
    ];
    for (const [input, expected] of cases) {
      const params = parseListParams("returns", input);
      const mine = await localList(a.db, "returns", params, 50, TZ);
      const theirs = await listResource(mongo.db, "returns", params, viewer());
      const ids = (page: { items: unknown[] }) =>
        page.items.map((r) => (r as { id: string }).id);
      expect(ids(mine).sort(), JSON.stringify(input)).toEqual(
        [...expected].sort(),
      );
      expect(ids(theirs), JSON.stringify(input)).toEqual(ids(mine));
    }
    const settlements = (record: { extra: Record<string, unknown[]> } | null) =>
      (
        (record?.extra.settlements ?? []) as Array<{
          id: string;
          status: string;
        }>
      ).map((r) => [r.id, r.status]);
    const mine = await localRecord(a.db, "returns", ret);
    const theirs = await getRecord(mongo.db, "returns", ret, viewer());
    expect(settlements(mine)).toEqual([
      [first, "voided"],
      [second, "active"],
    ]);
    expect(settlements(theirs)).toEqual(settlements(mine));
  }, 60_000);
});

describe("a company return, whatever changed on another device", () => {
  it("from a batch with no costed stock moves no cost, on the device and the server", async () => {
    const a = await phone();
    at("2026-12-01T06:00:00Z");
    const product = newId();
    // On the shelf before anybody said what it costs: 100 tablets, cost unknown.
    await run(a, "medicine.create", {
      product: {
        id: product,
        name: "Free sample",
        unit: "tab",
        purchasePrice: 0,
        sellingPrice: 1_500,
        trackBatch: true,
        sku: "SAMPLE",
      },
      pharmacy: { catalogId: null },
    });
    await run(a, "stock.opening", {
      id: newId(),
      date: "2026-12-01",
      lines: [
        {
          productId: product,
          productName: "Free sample",
          unit: "tab",
          factor: 1,
          qty: 100_000,
          batchNo: "BX1",
          expiry: "2027-07-31",
        },
      ],
    });
    const supplier = newId();
    await run(a, "supplier.create", { id: supplier, name: "Rep" });
    await a.sync();
    await run(a, "product.update", {
      id: product,
      baseVersion: (await a.db.products.get(product))?.version,
      changes: { purchasePrice: 1_000 },
    });
    at(`${DAY}T06:00:00Z`);
    const ret = await companyReturn(a, { product, supplier }, 5);
    const batch = bxId(product);
    expect(await a.db.batches.get(batch)).toMatchObject({
      qty: 50_000,
      costTotal: 0,
      costQty: 0,
    });
    await a.sync();
    await noneFailed(a);
    // The claim still has its value: only the batch's own figures are left alone.
    expect(await serverDoc("returns", ret)).toMatchObject({ total: 50_000 });
    expect(await serverDoc("batches", batch)).toMatchObject({
      qty: 50_000,
      costTotal: 0,
      costQty: 0,
    });
    expect(
      (await serverDoc("stockMovements", `${ret}:m0`))?.costDelta,
    ).toBeUndefined();
    await agree(a, {
      products: [product],
      batches: [batch],
      suppliers: [supplier],
    });
  }, 60_000);

  it("a settlement made before the supplier was deleted elsewhere is kept: cash and goods did come in", async () => {
    const { serverCash } = await import("@/server/cash");
    // (The audit log is off unless the shop switches it on, src/server/audit.ts.)
    await mongo.db.collection("settings").insertOne({
      _id: `${storeId}:${AUDIT_SETTING}` as never,
      storeId,
      value: true,
    });
    const a = await phone();
    const s = await shop(a);
    at(`${DAY}T06:00:00Z`);
    const rep = newId();
    await run(a, "supplier.create", { id: rep, name: "Rep 2" });
    const ret = await companyReturn(a, { ...s, supplier: rep }, 20);
    await a.sync();
    const b = await phone();
    await b.sync();

    const settle = newId();
    await run(a, "purchaseReturn.settle", {
      id: settle,
      returnId: ret,
      credited: 50_000,
      cashBack: 1_000,
    });
    await run(b, "supplier.delete", {
      id: rep,
      baseVersion: (await b.db.suppliers.get(rep))?.version,
    });
    await b.sync();
    await noneFailed(b);
    await a.sync();
    await noneFailed(a);
    expect(await serverDoc("returns", settle)).toMatchObject({
      status: "active",
      credited: 50_000,
      cashBack: 1_000,
    });
    const mine = await loadCash(a.db, DAY, TZ);
    expect(mine.flow.supplierRefunds).toBe(1_000);
    expect((await serverCash(mongo.db, storeId, DAY, TZ)).flow).toEqual(
      mine.flow,
    );
    // The account is gone: nothing is written on it, and the owner can see why.
    expect(
      await serverDoc("ledgerEntries", settlementIds.ledger(settle)),
    ).toBeNull();
    expect(await serverDoc("suppliers", rep)).toMatchObject({ balance: 0 });
    expect(
      await mongo.db
        .collection("auditLogs")
        .countDocuments({ storeId, "newValue.supplierDeleted": true }),
    ).toBe(1);

    // Cancelling it takes the cash back out, and puts nothing on that account either.
    await run(a, "purchaseReturn.settleVoid", { settleId: settle });
    await a.sync();
    await noneFailed(a);
    expect(await serverDoc("suppliers", rep)).toMatchObject({ balance: 0 });
    expect((await loadCash(a.db, DAY, TZ)).flow.supplierRefunds).toBe(0);
  }, 60_000);
});

describe("an exchange, device and server (row 50)", () => {
  it("of goods paid by bKash: the drawer moves by the difference handed over, bKash by nothing", async () => {
    const { serverCash, serverMoney } = await import("@/server/cash");
    const { loadMoney } = await import("@/reports/cash-local");
    const a = await phone();
    const s = await shop(a);
    const sold = { ...sellTabs(s.product, 10), paymentMethod: "bkash" };
    await run(a, "sale.create", sold);
    const day = "2026-12-02";
    at(`${day}T06:00:00Z`);
    const ret = newId();
    // ৳60 of it back toward ৳150 of new goods: ৳90 in cash.
    const next = { ...sellTabs(s.product, 10), tendered: 15_000 };
    const back = (id: string, exchangeSaleId?: string) => ({
      id,
      saleId: sold.id,
      ...(exchangeSaleId ? { exchangeSaleId } : {}),
      lines: [
        {
          itemIndex: 0,
          productId: s.product,
          productName: "Tablet",
          unit: "tab",
          qty: 4_000,
          factor: 1,
          qtyBase: 4_000,
          unitPrice: 1_500,
        },
      ],
    });
    await runCommands(a.db, a.ctx, [
      { type: "saleReturn.create", input: back(ret, next.id) },
      { type: "sale.create", input: { ...next, exchangeOf: ret } },
    ]);
    await a.sync();
    await noneFailed(a);
    const mine = await loadCash(a.db, day, TZ);
    expect(mine.flow).toMatchObject({ sales: 15_000, customerRefunds: 6_000 });
    expect(mine.flow.totalIn - mine.flow.totalOut).toBe(9_000);
    expect((await serverCash(mongo.db, storeId, day, TZ)).flow).toEqual(
      mine.flow,
    );
    const range = { from: day, to: day };
    const money = await loadMoney(a.db, range, TZ);
    expect(money.methods.bkash).toMatchObject({ totalIn: 0, totalOut: 0 });
    expect(await serverMoney(mongo.db, storeId, range, TZ)).toEqual(money);

    // An ordinary return of the same sale still goes back the way it was paid.
    await run(a, "saleReturn.create", back(newId()));
    await a.sync();
    await noneFailed(a);
    const after = await loadMoney(a.db, range, TZ);
    expect(after.methods.bkash.customerRefunds).toBe(6_000);
    expect(after.methods.cash.customerRefunds).toBe(6_000);
    expect(await serverMoney(mongo.db, storeId, range, TZ)).toEqual(after);
  }, 60_000);

  it("both halves arrive linked, and only the difference is in both drawers", async () => {
    const { serverCash } = await import("@/server/cash");
    const a = await phone();
    const s = await shop(a);
    const sold = sellTabs(s.product, 10);
    await run(a, "sale.create", sold);
    at("2026-12-02T06:00:00Z");
    // 4 tablets back (৳60) toward 10 new ones (৳150): ৳90 is handed over.
    const ret = newId();
    const next = { ...sellTabs(s.product, 10), tendered: 15_000 };
    await runCommands(a.db, a.ctx, [
      {
        type: "saleReturn.create",
        input: {
          id: ret,
          saleId: sold.id,
          exchangeSaleId: next.id,
          lines: [
            {
              itemIndex: 0,
              productId: s.product,
              productName: "Tablet",
              unit: "tab",
              qty: 4_000,
              factor: 1,
              qtyBase: 4_000,
              unitPrice: 1_500,
            },
          ],
        },
      },
      { type: "sale.create", input: { ...next, exchangeOf: ret } },
    ]);
    await a.sync();
    await noneFailed(a);
    expect(await serverDoc("returns", ret)).toMatchObject({
      exchangeSaleId: next.id,
      total: 6_000,
    });
    expect(await serverDoc("sales", next.id)).toMatchObject({
      exchangeOf: ret,
      total: 15_000,
    });
    await agree(a, {
      products: [s.product],
      batches: [bxId(s.product)],
      suppliers: [s.supplier],
    });
    const mine = await loadCash(a.db, "2026-12-02", TZ);
    expect(mine.flow).toMatchObject({
      sales: 15_000,
      customerRefunds: 6_000,
    });
    expect(mine.flow.totalIn - mine.flow.totalOut).toBe(9_000);
    expect(
      (await serverCash(mongo.db, storeId, "2026-12-02", TZ)).flow,
    ).toEqual(mine.flow);
  }, 60_000);
});

describe("a stock count while another device sells (row 63)", () => {
  it("keeps both effects, on the server and on both devices", async () => {
    const counter = await phone();
    const s = await shop(counter);
    await counter.sync();
    const till = await phone();
    await till.sync();

    // The sheet, straight after a download: 300 in the batch.
    await counter.sync();
    const sheet = await localCountSheet(counter.db, { kind: "all" });
    expect(sheet.asOfSyncSeq).toBe(await getMeta(counter.db, "cursor"));
    const line = sheet.products[0].lines[0];
    expect(line).toMatchObject({ batchId: bxId(s.product), expected: 300_000 });

    // Meanwhile the till sells 20 and sends it; the counting device does not know.
    await run(till, "sale.create", sellTabs(s.product, 20));
    await till.sync();
    // 290 were on the shelf before that sale (10 missing).
    await run(counter, "stock.count", {
      id: newId(),
      asOfSyncSeq: sheet.asOfSyncSeq,
      lines: [
        {
          productId: s.product,
          batchId: line.batchId,
          expected: line.expected,
          counted: 290_000,
        },
      ],
    });
    await counter.sync();
    await till.sync();
    await noneFailed(counter);
    await noneFailed(till);

    expect(await serverDoc("batches", bxId(s.product))).toMatchObject({
      qty: 270_000,
    });
    expect(await serverDoc("products", s.product)).toMatchObject({
      stock: 270_000,
    });
    for (const d of [counter, till]) {
      expect((await d.db.batches.get(bxId(s.product)))?.qty).toBe(270_000);
      expect((await d.db.products.get(s.product))?.stock).toBe(270_000);
    }
  }, 60_000);

  it("is the same when the sale reaches the counting device before the count is saved", async () => {
    const counter = await phone();
    const s = await shop(counter);
    await counter.sync();
    const till = await phone();
    await till.sync();
    await counter.sync();
    const sheet = await localCountSheet(counter.db, { kind: "all" });
    await run(till, "sale.create", sellTabs(s.product, 20));
    await till.sync();
    // The counting device sells 5 itself and sends it; its background sync brings the 20.
    await run(counter, "sale.create", sellTabs(s.product, 5));
    await counter.sync();
    expect((await counter.db.batches.get(bxId(s.product)))?.qty).toBe(275_000);
    await run(counter, "stock.count", {
      id: newId(),
      asOfSyncSeq: sheet.asOfSyncSeq,
      lines: [
        {
          productId: s.product,
          batchId: bxId(s.product),
          expected: 300_000,
          counted: 290_000,
        },
      ],
    });
    expect((await counter.db.batches.get(bxId(s.product)))?.qty).toBe(265_000);
    await counter.sync();
    await noneFailed(counter);
    expect(await serverDoc("batches", bxId(s.product))).toMatchObject({
      qty: 265_000,
    });
    expect((await counter.db.products.get(s.product))?.stock).toBe(265_000);
  }, 60_000);

  it("every movement a device sent carries the server's sequence once it was sent", async () => {
    const a = await phone();
    const s = await shop(a);
    await run(a, "sale.create", sellTabs(s.product, 3));
    const unplaced = async () =>
      (await a.db.stockMovements.toArray())
        .filter((m) => m.syncSeq === undefined)
        .map((m) => m.id);
    expect(await unplaced()).not.toEqual([]);
    // What a count's figure rests on (expectedOnDevice): sent, not downloaded yet.
    await pushAll(a.db, a.transport, a.options);
    expect(await unplaced()).toEqual([]);
  }, 60_000);

  it("after a sale here that was only sent: no sheet until a download, then the right one", async () => {
    const a = await phone();
    const s = await shop(a);
    await a.sync();
    await run(a, "sale.create", sellTabs(s.product, 20));
    const sheet = () => localCountSheet(a.db, { kind: "all" });
    await expect(sheet()).rejects.toThrow(/COUNT_OUTBOX/);
    // A save only sends (src/sync/manager.ts): the position stays before the sale.
    await syncOnce(a.db, a.transport, { ...a.options, skipPull: true });
    await expect(sheet()).rejects.toThrow(/COUNT_STALE_PULL/);

    const count = async () => {
      const fresh = await freshLocalSheet({ kind: "all" }, undefined, {
        db: a.db,
        sync: async () => {
          await a.sync();
        },
        failed: () => false,
        wait: async () => undefined,
      });
      const [line] = fresh.products[0].lines;
      expect(line.expected).toBe(280_000);
      // Exactly what is there: the sale is not taken out again.
      await run(a, "stock.count", {
        id: newId(),
        asOfSyncSeq: fresh.asOfSyncSeq,
        lines: [
          {
            productId: s.product,
            batchId: line.batchId,
            expected: line.expected,
            counted: 280_000,
          },
        ],
      });
      await syncOnce(a.db, a.transport, { ...a.options, skipPull: true });
      await noneFailed(a);
      expect(await serverDoc("batches", bxId(s.product))).toMatchObject({
        qty: 280_000,
      });
      expect((await a.db.batches.get(bxId(s.product)))?.qty).toBe(280_000);
    };
    await count();
    // And again within two minutes.
    await count();
  }, 60_000);

  it("each line against its own reading: sold before its shelf was counted, or after", async () => {
    const a = await phone();
    const s = await shop(a);
    const other = await shop(a, "Beximco");
    await a.sync();
    const till = await phone();
    await till.sync();
    await a.sync();
    const sheet = await localCountSheet(a.db, { kind: "all" });
    // 10 of each sold at the till; then only the second shelf is counted, on a new reading.
    for (const p of [s.product, other.product])
      await run(till, "sale.create", sellTabs(p, 10));
    await till.sync();
    await a.sync();
    const later = await localCountSheet(a.db, {
      kind: "products",
      ids: [other.product],
    });
    expect(later.products.map((p) => p.lines[0].expected)).toEqual([290_000]);
    const id = newId();
    await run(a, "stock.count", {
      id,
      asOfSyncSeq: sheet.asOfSyncSeq,
      lines: [
        {
          productId: s.product,
          batchId: bxId(s.product),
          expected: 300_000,
          counted: 300_000,
        },
        {
          productId: other.product,
          batchId: bxId(other.product),
          expected: 290_000,
          counted: 290_000,
          asOfSyncSeq: later.asOfSyncSeq,
        },
      ],
    });
    await a.sync();
    await noneFailed(a);
    for (const p of [s.product, other.product]) {
      expect((await a.db.batches.get(bxId(p)))?.qty).toBe(290_000);
      expect(await serverDoc("batches", bxId(p))).toMatchObject({
        qty: 290_000,
      });
    }
    expect(await serverDoc("stockCounts", id)).toMatchObject({
      flags: ["movedDuring"],
      movedDuring: [bxId(s.product)],
    });
  }, 60_000);

  /** 300 in one batch and 50 in another of the same medicine; the sheet; then they are merged. */
  async function mergedDuring() {
    const a = await phone();
    const s = await shop(a);
    const small = batchOf(s.product, "BX1A", "2027-07-31");
    await run(a, "stock.opening", {
      id: newId(),
      date: "2026-12-01",
      lines: [
        {
          productId: s.product,
          productName: "Tablet",
          unit: "tab",
          factor: 1,
          qty: 50_000,
          unitCost: 1_000,
          batchNo: "BX1A",
          expiry: "2027-07-31",
        },
      ],
    });
    await a.sync();
    const b = await phone();
    await b.sync();
    await a.sync();
    const sheet = await localCountSheet(a.db, { kind: "all" });
    await run(b, "batch.merge", {
      id: newId(),
      productId: s.product,
      fromBatchId: small,
      toBatchId: bxId(s.product),
      reason: "same batch",
    });
    await b.sync();
    await noneFailed(b);
    await a.sync();
    const count = async (counted: Record<string, number>) => {
      const lines = sheet.products[0].lines.filter(
        (l) => counted[l.batchId as string] !== undefined,
      );
      await run(a, "stock.count", {
        id: newId(),
        asOfSyncSeq: sheet.asOfSyncSeq,
        lines: lines.map((l) => ({
          productId: s.product,
          batchId: l.batchId,
          expected: l.expected,
          counted: counted[l.batchId as string],
        })),
      });
      const mine = await a.db.batches.get(bxId(s.product));
      await a.sync();
      await noneFailed(a);
      // The device had it right before the server said so.
      expect((await a.db.batches.get(bxId(s.product)))?.qty).toBe(mine?.qty);
      await agree(a, {
        products: [s.product],
        batches: [small, bxId(s.product)],
        suppliers: [s.supplier],
      });
      return mine?.qty;
    };
    return { big: bxId(s.product), small, count };
  }

  it("a batch merged into another meanwhile is counted as the batch it was", async () => {
    const { small, count } = await mergedDuring();
    // Right, and then two missing from it: only those leave the batch that has its stock now.
    expect(await count({ [small]: 50_000 })).toBe(350_000);
    expect(await count({ [small]: 48_000 })).toBe(348_000);
  }, 60_000);

  it("both halves of a merge counted: each keeps its own line", async () => {
    const { big, small, count } = await mergedDuring();
    expect(await count({ [small]: 49_000, [big]: 297_000 })).toBe(346_000);
  }, 60_000);

  it("a product deleted meanwhile leaves the count, the rest is saved", async () => {
    const a = await phone();
    const s = await shop(a);
    const other = await shop(a, "Beximco");
    await a.sync();
    const b = await phone();
    await b.sync();
    await a.sync();
    const sheet = await localCountSheet(a.db, { kind: "all" });
    await run(b, "product.delete", {
      id: other.product,
      baseVersion: (await b.db.products.get(other.product))?.version,
    });
    await b.sync();
    await noneFailed(b);
    await a.sync();
    const line = (productId: string) => ({
      productId,
      batchId: bxId(productId),
      expected: 300_000,
      counted: 290_000,
    });
    const send = (...products: string[]) =>
      run(a, "stock.count", {
        id: newId(),
        asOfSyncSeq: sheet.asOfSyncSeq,
        lines: products.map(line),
      });
    await send(other.product, s.product);
    await a.sync();
    await noneFailed(a);
    expect(await serverDoc("products", s.product)).toMatchObject({
      stock: 290_000,
    });
    // Nothing else left in it: said so.
    await expect(send(other.product)).rejects.toThrow(/NOT_FOUND:product/);
  }, 60_000);
});
