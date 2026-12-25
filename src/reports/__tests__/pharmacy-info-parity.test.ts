import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "@/commands/local/run";
import { approveReview } from "@/lib/catalog-review";
import { newId } from "@/lib/ids";
import { VAT_LINE_YEARLY } from "@/lib/turnover-vat";
import { CATALOG_COL } from "@/server/catalog/store";
import { serverCatalogReview, serverTurnover } from "@/server/pharmacy-info";
import { serverSummary } from "@/server/reports";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { loadCatalogReview } from "../catalog-review-local";
import { rangeBounds } from "../compute";
import { loadSummary } from "../local";
import { turnoverDays, turnoverMonths, turnoverView } from "../turnover";
import { loadTurnover } from "../turnover-local";

vi.mock("server-only", () => ({}));

/**
 * The Phase 5 information reports (plan §10): turnover by month next to the VAT line, and the "not
 * in catalog" review list, the same from the device that did the work, a second one and the server.
 */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Info pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
  // The one catalog medicine the shops link to.
  await mongo.db.collection(CATALOG_COL.items).insertOne({
    _id: "i-napa",
    v: 1,
    brand: "Napa",
    companyId: "co",
    formId: "tab",
    strength: "500 mg",
    genericIds: [],
    genericText: "Paracetamol",
    dar: [],
    rx: "otc",
    system: "allopathic",
    status: "active",
    packs: [],
    tok: ["napa"],
  } as never);
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const TZ = "Asia/Dhaka";
const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);

async function medicine(
  d: Device,
  name: string,
  pharmacy: Record<string, unknown>,
) {
  const id = newId();
  await run(d, "medicine.create", {
    product: {
      id,
      name,
      unit: "tab",
      purchasePrice: 1_000,
      sellingPrice: 1_500,
      sku: name.toUpperCase().replace(/\W/g, ""),
    },
    pharmacy,
  });
  return id;
}

const line = (productId: string, name: string, qty: number) => ({
  productId,
  productName: name,
  productNameBn: "",
  unit: "tab" as const,
  qty,
  listPrice: 1_500,
  unitPrice: 1_500,
  unitCost: 1_000,
  discount: 0,
});

async function sale(d: Device, productId: string, qty: number) {
  const id = newId();
  await run(d, "sale.create", {
    id,
    lines: [line(productId, "Napa", qty)],
    tendered: 100_000_000,
  });
  return id;
}

const giveBack = (d: Device, saleId: string, productId: string, qty: number) =>
  run(d, "saleReturn.create", {
    id: newId(),
    saleId,
    lines: [
      {
        itemIndex: 0,
        productId,
        productName: "Napa",
        productNameBn: "",
        unit: "tab",
        qty,
        unitPrice: 1_500,
      },
    ],
    settlement: "cash",
  });

describe("turnover next to the VAT line", () => {
  it("is the same on both devices and the server, and is the summary report's net sales", async () => {
    const a = await createDevice(mongo, storeId, "owner", ownerId);
    const b = await createDevice(mongo, storeId, "owner", ownerId);
    const napa = await medicine(a, "Napa", { catalogId: "i-napa" });
    const s1 = await sale(a, napa, 100_000);
    await sale(a, napa, 40_000);
    const cancelled = await sale(a, napa, 500_000);
    await run(a, "sale.void", { saleId: cancelled, reason: "mistake" });
    await giveBack(a, s1, napa, 10_000);
    await a.sync();
    await b.sync();

    const mine = await loadTurnover(a.db, TZ);
    expect(mine.months).toEqual([
      { month: mine.today.slice(0, 7), turnover: 130 * 1_500 },
    ]);
    expect(await loadTurnover(b.db, TZ)).toEqual(mine);
    expect(await serverTurnover(mongo.db, { storeId, timeZone: TZ })).toEqual(
      mine,
    );

    const month = { from: `${mine.today.slice(0, 7)}-01`, to: mine.today };
    const [onDevice, onServer] = await Promise.all([
      loadSummary(a.db, month, TZ),
      serverSummary(mongo.db, storeId, month, TZ),
    ]);
    expect(onDevice.netSales).toBe(mine.months[0].turnover);
    expect(onServer.netSales).toBe(mine.months[0].turnover);

    const view = turnoverView(mine);
    expect(view.last12).toBe(130 * 1_500);
    expect(view.left).toBe(VAT_LINE_YEARLY - 130 * 1_500);
    expect(view.state).toBe("below");
  });

  it("puts each sale in the shop's own month, back to the first one the report needs", async () => {
    const other = await mongo.seedStore("Old sales");
    const d = await createDevice(
      mongo,
      other,
      "owner",
      await mongo.seedUser(other, "owner"),
    );
    const today = "2026-12-25";
    const { start } = rangeBounds(turnoverDays(today), TZ);
    const doc = (
      id: string,
      createdAt: string,
      total: number,
      status = "active",
    ) => ({ id, createdAt, total, status, storeId: other, version: 1 });
    const sales = [
      // 11 pm on 30 November in UTC is already December in Dhaka.
      doc("s1", "2026-11-30T23:00:00.000Z", 700),
      doc("s2", "2026-11-30T17:00:00.000Z", 1_000),
      doc("s3", start, 50),
      doc("s4", "2024-01-05T00:00:00.000Z", 9_000),
      doc("s5", "2026-10-01T00:00:00.000Z", 400, "voided"),
      // Sold before the period, returned in it; the same for one since cancelled.
      doc("s6", "2024-01-06T00:00:00.000Z", 300),
      doc("s7", "2024-01-07T00:00:00.000Z", 300, "voided"),
    ];
    const ret = (
      id: string,
      refId: string,
      total: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      refId,
      total,
      kind: "sale",
      createdAt: "2026-12-02T05:00:00.000Z",
      storeId: other,
      version: 1,
      ...extra,
    });
    const returns = [
      ret("r1", "s2", 100),
      ret("r2", "s6", 20),
      ret("r3", "s7", 5_000),
      ret("r4", "s5", 5_000),
      ret("r5", "s2", 5_000, { status: "voided" }),
      ret("r6", "p1", 5_000, { kind: "purchase" }),
    ];
    await d.db.sales.bulkPut(sales as never);
    await d.db.returns.bulkPut(returns as never);
    const stored = (docs: Array<{ id: string }>) =>
      docs.map(({ id, ...rest }) => ({ ...rest, _id: `${other}-${id}` }));
    await mongo.db.collection("sales").insertMany(stored(sales) as never);
    await mongo.db.collection("returns").insertMany(
      stored(returns).map((r) => ({
        ...r,
        refId: `${other}-${(r as unknown as { refId: string }).refId}`,
      })) as never,
    );

    const expected = {
      today,
      months: [
        { month: "2025-02", turnover: 50 },
        { month: "2026-11", turnover: 1_000 },
        { month: "2026-12", turnover: 700 - 100 - 20 },
      ],
    };
    expect(await loadTurnover(d.db, TZ, today)).toEqual(expected);
    expect(
      await serverTurnover(
        mongo.db,
        { storeId: other, timeZone: TZ },
        Date.parse("2026-12-25T06:00:00.000Z"),
      ),
    ).toEqual(expected);
  });

  it("nothing sold: no months, and the report still has its rows", () => {
    expect(turnoverMonths({ sales: [], returns: [] })).toEqual([]);
    const view = turnoverView({ today: "2026-12-25", months: [] });
    expect(view.rows).toHaveLength(12);
    expect(view.yearlyPace).toBeNull();
  });
});

describe("the 'not in catalog' review list", () => {
  it("is the same on both devices and the server, and approving takes a medicine off it", async () => {
    const shop = await mongo.seedStore("Review pharmacy");
    const owner = await mongo.seedUser(shop, "owner");
    const a = await createDevice(mongo, shop, "owner", owner);
    const b = await createDevice(mongo, shop, "owner", owner);
    await medicine(a, "Napa", { catalogId: "i-napa" });
    const herbal = await medicine(a, "Herbal mix", {
      catalogId: null,
      generic: "Herbal",
      company: "Local",
    });
    const quick = newId();
    await run(a, "medicine.quickAdd", {
      id: quick,
      catalogId: "i-napa",
      name: "Napa 500 mg Tab",
      unit: "tab",
      packs: [{ unit: "strip", base: 10 }],
      mrp: 1_000,
      mrpPer: 10,
    });
    const gone = await medicine(a, "Gone", { catalogId: null });
    await run(a, "product.delete", { id: gone, baseVersion: 1 });
    await a.sync();
    await b.sync();

    const { rows } = await loadCatalogReview(a.db);
    expect(new Set(rows.map((r) => r.productId))).toEqual(
      new Set([herbal, quick]),
    );
    expect(rows.find((r) => r.productId === herbal)).toMatchObject({
      name: "Herbal mix",
      kinds: ["custom"],
      generic: "Herbal",
      company: "Local",
      stock: 0,
    });
    expect(rows.find((r) => r.productId === quick)?.kinds).toEqual([
      "quickAdd",
    ]);
    expect((await loadCatalogReview(b.db)).rows).toEqual(rows);
    expect((await serverCatalogReview(mongo.db, shop)).rows).toEqual(rows);

    for (const row of rows)
      await run(b, "medicine.update", {
        id: row.productId,
        baseVersion: (await b.db.products.get(row.productId))?.version,
        pharmacy: approveReview(row),
      });
    await b.sync();
    await a.sync();
    expect((await loadCatalogReview(a.db)).rows).toEqual([]);
    expect((await loadCatalogReview(b.db)).rows).toEqual([]);
    expect((await serverCatalogReview(mongo.db, shop)).rows).toEqual([]);
  });
});
