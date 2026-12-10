import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import { parseListParams } from "@/data/spec";
import { levelPrice } from "@/lib/packs";
import type { OpEnvelope, PushResult } from "@/schemas/sync";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { listResource } from "../data/service";
import { runOnlineCommand } from "../online-commands";
import { handlePush } from "../sync/push";

/**
 * Pharmacy mode, Phase 1A, on the server: pack levels (a strip of 10 tablets, a box of 30), prices
 * from the printed MRP, stock in base units, refunds of part of a strip, the shop's kind as a
 * checked setting, and the base unit locked once stock has moved. Grocery behaviour is covered by
 * the other server tests, which must keep passing unchanged.
 */

let mongo: TestMongo;
let storeId: string;
let owner: string;
let cashier: string;
const device = randomUUID();

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore();
  await mongo.enableAudit(storeId);
  owner = await mongo.seedUser(storeId, "owner");
  cashier = await mongo.seedUser(storeId, "cashier");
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
    { deviceId: device, appVersion: "0.2.0", ops },
  );
  return res.results;
}

const col = (name: string) => mongo.db.collection(name);
const productOf = (id: string) => col("products").findOne({ _id: id as never });
const stockOf = async (id: string) => (await productOf(id))?.stock as number;

// The worked example: a box of 3 strips of 10 tablets, ৳455 printed on the box.
const MRP = { mrp: 45_500, mrpPer: 30 };
const TAB = levelPrice(MRP.mrp, MRP.mrpPer, 1); // 1516
const STRIP = levelPrice(MRP.mrp, MRP.mrpPer, 10); // 15166
const priceRef = { batchId: null, ...MRP };

async function addMedicine(
  stock = 300_000,
  extra: Record<string, unknown> = {},
) {
  const id = randomUUID();
  const [result] = await push(
    op("product.create", {
      id,
      name: "Seclo 20",
      nameBn: "",
      sku: "",
      barcode: "",
      categoryId: null,
      unit: "tab",
      purchasePrice: 1200,
      // Whatever the device says: the server works it out from the MRP.
      sellingPrice: 1,
      lowStockThreshold: 0,
      description: "",
      isActive: true,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      ...MRP,
      aliases: "Omeprazole 20mg Square",
      openingStock: stock,
      openingMovementId: randomUUID(),
      ...extra,
    }),
  );
  expect(result.status).toBe("applied");
  return id;
}

const stripLine = (productId: string, over: Record<string, unknown> = {}) => ({
  productId,
  productName: "Seclo 20",
  productNameBn: "",
  unit: "strip",
  qty: 1000,
  factor: 10,
  priceRef,
  listPrice: STRIP,
  unitPrice: STRIP,
  // Never trusted: the server takes the cost from the product.
  unitCost: 0,
  discount: 0,
  ...over,
});

let invoice = 0;
function sale(lines: unknown[], over: Record<string, unknown> = {}) {
  const id = randomUUID();
  return {
    id,
    payload: {
      id,
      invoiceNo: `PH-${String(++invoice).padStart(4, "0")}`,
      customerId: null,
      customerName: "",
      lines,
      discount: 0,
      tendered: 1_000_000,
      paymentMethod: "cash",
      notes: "",
      ...over,
    },
  };
}

describe("product with packs and an MRP", () => {
  it("derives the selling price per base unit from the MRP", async () => {
    const id = await addMedicine();
    expect(await productOf(id)).toMatchObject({
      sellingPrice: TAB,
      mrp: 45_500,
      mrpPer: 30,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
    });
  });

  it("refuses packs that break the rules, and pack levels counted in parts", async () => {
    const [notMultiple] = await push(
      op("product.create", {
        id: randomUUID(),
        name: "Bad packs",
        unit: "tab",
        purchasePrice: 100,
        sellingPrice: 120,
        packs: [
          { unit: "strip", base: 10 },
          { unit: "box", base: 25 },
        ],
        openingStock: 0,
        openingMovementId: randomUUID(),
      }),
    );
    expect(notMultiple).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });

    // A shop's own unit that allows decimals cannot be a pack level.
    await push(
      op("unit.save", {
        code: "u_loose",
        name: "Loose",
        decimals: 3,
        removed: false,
        baseVersion: 0,
      }),
    );
    const [parts] = await push(
      op("product.create", {
        id: randomUUID(),
        name: "Loose packs",
        unit: "tab",
        purchasePrice: 100,
        sellingPrice: 120,
        packs: [{ unit: "u_loose", base: 10 }],
        openingStock: 0,
        openingMovementId: randomUUID(),
      }),
    );
    expect(parts).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });
  });

  it("remembers the MRP it had when the owner changes it, and re-derives the selling price", async () => {
    const id = await addMedicine();
    const before = await productOf(id);
    const [result] = await push(
      op("product.update", {
        id,
        baseVersion: before?.version,
        changes: { mrp: 42_000, sellingPrice: 99_999 },
      }),
    );
    expect(result.status).toBe("applied");
    const after = await productOf(id);
    expect(after).toMatchObject({
      mrp: 42_000,
      mrpPer: 30,
      sellingPrice: 1400,
      previousMrp: 45_500,
      previousMrpPer: 30,
      previousSellingPrice: TAB,
    });
    expect(typeof after?.mrpChangedAt).toBe("string");
  });

  it("finds a medicine by its generic name or company (aliases)", async () => {
    const id = await addMedicine();
    const page = await listResource(
      mongo.db,
      "products",
      parseListParams("products", { q: "omeprazole" }),
      { storeId, canSeeCost: true },
      { limit: 100 },
    );
    expect(page.items.map((i) => (i as { id?: string }).id)).toContain(id);
  });
});

describe("base unit lock", () => {
  it("refuses a new base unit once stock has moved, and allows it before", async () => {
    const stocked = await addMedicine(10_000);
    const p = await productOf(stocked);
    const [locked] = await push(
      op("product.update", {
        id: stocked,
        baseVersion: p?.version,
        changes: { unit: "cap" },
      }),
    );
    expect(locked).toMatchObject({ status: "rejected", error: "UNIT_LOCKED" });
    expect((await productOf(stocked))?.unit).toBe("tab");

    const fresh = await addMedicine(0);
    const q = await productOf(fresh);
    const [allowed] = await push(
      op("product.update", {
        id: fresh,
        baseVersion: q?.version,
        changes: { unit: "cap" },
      }),
    );
    expect(allowed.status).toBe("applied");
    expect((await productOf(fresh))?.unit).toBe("cap");

    // Other edits of a product with stock are unaffected.
    const [renamed] = await push(
      op("product.update", {
        id: stocked,
        baseVersion: p?.version,
        changes: { name: "Seclo 20 mg" },
      }),
    );
    expect(renamed.status).toBe("applied");
  });

  it("still lets a product without packs change its unit after stock has moved, as before", async () => {
    const id = await addMedicine(10_000, {
      unit: "pcs",
      packs: [],
      mrp: null,
      mrpPer: null,
    });
    const p = await productOf(id);
    const [changed] = await push(
      op("product.update", {
        id,
        baseVersion: p?.version,
        changes: { unit: "box" },
      }),
    );
    expect(changed.status).toBe("applied");
    expect((await productOf(id))?.unit).toBe("box");
  });
});

describe("sale.create with pack levels", () => {
  it("accepts a cashier's strip sale at the strip's MRP price, costing it per strip and taking tablets off", async () => {
    const id = await addMedicine(300_000);
    const s = sale([stripLine(id)]);
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.items[0]).toMatchObject({
      unit: "strip",
      qty: 1000,
      factor: 10,
      priceRef,
      listPrice: STRIP,
      unitPrice: STRIP,
      unitCost: 12_000,
      lineTotal: STRIP,
    });
    expect(stored?.total).toBe(STRIP);
    expect(await stockOf(id)).toBe(290_000);
    expect(
      await col("stockMovements").findOne({ refId: s.id, type: "sale" }),
    ).toMatchObject({ qtyDelta: -10_000 });
  });

  it("accepts a pharmacy's rounding down to the whole taka (up to 99 poisha)", async () => {
    const id = await addMedicine();
    const s = sale([stripLine(id)], { rounding: -66, tendered: 15_100 });
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    expect(await col("sales").findOne({ _id: s.id as never })).toMatchObject({
      total: 15_100,
      rounding: -66,
      paid: 15_100,
      due: 0,
    });
  });

  it("refuses a line priced above the MRP it says it was priced from, even for the owner", async () => {
    const id = await addMedicine();
    const s = sale([
      stripLine(id, { unitPrice: STRIP + 1, listPrice: STRIP + 1 }),
    ]);
    const [result] = await push(op("sale.create", s.payload));
    expect(result).toMatchObject({ status: "rejected", error: "ABOVE_MRP" });
    expect(await col("sales").countDocuments({ _id: s.id as never })).toBe(0);
    expect(await stockOf(id)).toBe(300_000);
  });

  it("honours a sale rung up at the old MRP before the owner lowered it", async () => {
    const id = await addMedicine();
    // Rung up offline long before the change reaches the server.
    const s = sale([stripLine(id)]);
    const rungUp = op("sale.create", s.payload, {
      actorUserId: cashier,
      createdAt: "2026-01-05T09:00:00.000Z",
    });
    const p = await productOf(id);
    const [lowered] = await push(
      op("product.update", {
        id,
        baseVersion: p?.version,
        changes: { mrp: 42_000 },
      }),
    );
    expect(lowered.status).toBe("applied");

    const [result] = await push(rungUp);
    expect(result.status).toBe("applied");
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.items[0]).toMatchObject({
      listPrice: STRIP,
      unitPrice: STRIP,
    });
    expect(
      await col("auditLogs").countDocuments({
        entityId: s.id,
        action: "sale.stalePrice",
      }),
    ).toBe(1);

    // A sale made now at the old MRP is a price change the cashier may not make.
    const late = sale([stripLine(id, { unitPrice: STRIP - 100 })]);
    const [denied] = await push(
      op("sale.create", late.payload, { actorUserId: cashier }),
    );
    expect(denied).toMatchObject({ status: "rejected", error: "FORBIDDEN" });

    // And at the new MRP it is simply the list price.
    const now = sale([
      stripLine(id, {
        priceRef: { batchId: null, mrp: 42_000, mrpPer: 30 },
        listPrice: 14_000,
        unitPrice: 14_000,
      }),
    ]);
    const [fine] = await push(
      op("sale.create", now.payload, { actorUserId: cashier }),
    );
    expect(fine.status).toBe("applied");
  });

  const earlier = "2026-01-05T09:00:00.000Z";
  const auditCount = (entityId: string, action: string) =>
    col("auditLogs").countDocuments({ entityId, action });

  it("honours an offline sale at the old selling price when the owner then gives the product an MRP", async () => {
    // A grocery-style product (no MRP yet), sold offline at its selling price, no MRP on the line.
    const id = await addMedicine(300_000, {
      mrp: undefined,
      mrpPer: undefined,
      packs: undefined,
      sellingPrice: 150,
    });
    const s = sale([
      stripLine(id, {
        unit: "tab",
        qty: 1000,
        factor: 1,
        priceRef: undefined,
        listPrice: 150,
        unitPrice: 150,
      }),
    ]);
    const rungUp = op("sale.create", s.payload, {
      actorUserId: cashier,
      createdAt: earlier,
    });
    const p = await productOf(id);
    const [mrpSet] = await push(
      op("product.update", {
        id,
        baseVersion: p?.version,
        changes: { mrp: 120, mrpPer: 1 },
      }),
    );
    expect(mrpSet.status).toBe("applied");
    expect(await productOf(id)).toMatchObject({
      sellingPrice: 120,
      previousSellingPrice: 150,
    });

    const [result] = await push(rungUp);
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: s.id as never }))?.items[0],
    ).toMatchObject({ listPrice: 150, unitPrice: 150 });
    expect(await auditCount(s.id, "sale.stalePrice")).toBe(1);
  });

  it("honours a version-1 sale (no MRP on the line) at the price before the owner lowered the MRP", async () => {
    const id = await addMedicine();
    const s = sale([
      {
        productId: id,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "tab",
        qty: 1000,
        listPrice: TAB,
        unitPrice: TAB,
        unitCost: 0,
        discount: 0,
      },
    ]);
    const rungUp = op("sale.create", s.payload, {
      schemaVersion: 1,
      actorUserId: cashier,
      createdAt: earlier,
    });
    const p = await productOf(id);
    await push(
      op("product.update", {
        id,
        baseVersion: p?.version,
        changes: { mrp: 42_000 },
      }),
    );
    const [result] = await push(rungUp);
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: s.id as never }))?.items[0],
    ).toMatchObject({ listPrice: TAB, unitPrice: TAB });
  });

  it("honours a strip sold offline at the MRP the owner then removed", async () => {
    const id = await addMedicine();
    const s = sale([stripLine(id)]);
    const rungUp = op("sale.create", s.payload, {
      actorUserId: cashier,
      createdAt: earlier,
    });
    const p = await productOf(id);
    const [removed] = await push(
      op("product.update", {
        id,
        baseVersion: p?.version,
        changes: { mrp: null, mrpPer: null },
      }),
    );
    expect(removed.status).toBe("applied");
    expect(await productOf(id)).toMatchObject({ previousMrp: 45_500 });

    const [result] = await push(rungUp);
    expect(result.status).toBe("applied");
    expect(
      (await col("sales").findOne({ _id: s.id as never }))?.items[0],
    ).toMatchObject({ listPrice: STRIP, unitPrice: STRIP });
    expect(await auditCount(s.id, "sale.stalePrice")).toBe(1);
  });

  it("flags a line charged above the product's MRP, whatever MRP the line names", async () => {
    const id = await addMedicine();
    const noRef = sale([
      stripLine(id, { priceRef: undefined, unitPrice: 50_000 }),
    ]);
    const madeUp = sale([
      stripLine(id, {
        priceRef: { batchId: null, mrp: 9_999_999, mrpPer: 1 },
        unitPrice: 50_000,
      }),
    ]);
    const [a, b] = await push(
      op("sale.create", noRef.payload),
      op("sale.create", madeUp.payload),
    );
    expect(a.status).toBe("applied");
    expect(b.status).toBe("applied");
    for (const s of [noRef, madeUp]) {
      expect(
        (await col("sales").findOne({ _id: s.id as never }))?.items[0],
      ).toMatchObject({ listPrice: STRIP, unitPrice: 50_000 });
      expect(await auditCount(s.id, "sale.aboveMrp")).toBe(1);
    }
    // A line at the MRP is not flagged.
    const fine = sale([stripLine(id)]);
    await push(op("sale.create", fine.payload));
    expect(await auditCount(fine.id, "sale.aboveMrp")).toBe(0);
  });

  it("keeps a sale in a level the product no longer has, priced by its size, and flags it", async () => {
    const id = await addMedicine();
    const s = sale([
      stripLine(id, {
        unit: "packet",
        factor: 20,
        listPrice: levelPrice(MRP.mrp, MRP.mrpPer, 20),
        unitPrice: levelPrice(MRP.mrp, MRP.mrpPer, 20),
      }),
    ]);
    const [result] = await push(
      op("sale.create", s.payload, { actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    expect(await stockOf(id)).toBe(280_000);
    expect(
      await col("auditLogs").countDocuments({
        entityId: s.id,
        action: "sale.unknownLevel",
      }),
    ).toBe(1);
  });

  it("reads a version-1 payload (no factor) as sold in the product's own unit", async () => {
    const id = await addMedicine(50_000);
    const s = sale([
      {
        productId: id,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "tab",
        qty: 2000,
        listPrice: TAB,
        unitPrice: TAB,
        unitCost: 0,
        discount: 0,
      },
    ]);
    const [result] = await push(
      op("sale.create", s.payload, { schemaVersion: 1, actorUserId: cashier }),
    );
    expect(result.status).toBe("applied");
    expect(await stockOf(id)).toBe(48_000);
    const stored = await col("sales").findOne({ _id: s.id as never });
    expect(stored?.items[0].factor).toBeUndefined();
    expect(stored?.items[0]).toMatchObject({ listPrice: TAB, unitCost: 1200 });
  });

  it("keeps a version the server does not know yet waiting, without applying it", async () => {
    const id = await addMedicine();
    const [result] = await push(
      op("sale.create", sale([stripLine(id)]).payload, {
        schemaVersion: OP_SCHEMA_VERSION + 1,
      }),
    );
    expect(result).toMatchObject({ status: "retry" });
    expect(await stockOf(id)).toBe(300_000);
  });
});

describe("void and returns in base units", () => {
  it("cancelling a strip sale puts its tablets back", async () => {
    const id = await addMedicine(100_000);
    const s = sale([stripLine(id, { qty: 2000 })]);
    await push(op("sale.create", s.payload));
    expect(await stockOf(id)).toBe(80_000);
    const [result] = await push(
      op("sale.void", {
        saleId: s.id,
        reason: "mistake",
        customerId: null,
        due: 0,
        lines: [{ productId: id, qty: 20_000 }],
      }),
    );
    expect(result.status).toBe("applied");
    expect(await stockOf(id)).toBe(100_000);
    expect(
      await col("stockMovements").findOne({ refId: s.id, type: "sale_return" }),
    ).toMatchObject({ qtyDelta: 20_000 });
  });

  const returnOf = (
    saleId: string,
    productId: string,
    line: Record<string, unknown>,
  ) => ({
    id: randomUUID(),
    saleId,
    returnNo: `R-PH-${Math.floor(Math.random() * 90_000 + 10_000)}`,
    customerId: null,
    lines: [
      {
        itemIndex: 0,
        productId,
        productName: "Seclo 20",
        productNameBn: "",
        unitPrice: 0,
        ...line,
      },
    ],
    settlement: "cash",
    restock: true,
    notes: "",
  });

  it("takes back 4 tablets and then 6 of a strip, refunding exactly what the strip cost", async () => {
    const id = await addMedicine(100_000);
    const s = sale([stripLine(id)]);
    await push(op("sale.create", s.payload));
    expect(await stockOf(id)).toBe(90_000);

    const four = returnOf(s.id, id, {
      unit: "tab",
      qty: 4000,
      factor: 1,
      qtyBase: 4000,
    });
    const [a] = await push(op("saleReturn.create", four));
    expect(a.status).toBe("applied");
    const first = await col("returns").findOne({ _id: four.id as never });
    expect(first?.total).toBe(6066);
    expect(first?.lines[0]).toMatchObject({
      unit: "tab",
      qty: 4000,
      factor: 1,
      qtyBase: 4000,
      amount: 6066,
    });
    expect(await stockOf(id)).toBe(94_000);

    const six = returnOf(s.id, id, {
      unit: "tab",
      qty: 6000,
      factor: 1,
      qtyBase: 6000,
    });
    const [b] = await push(op("saleReturn.create", six));
    expect(b.status).toBe("applied");
    const second = await col("returns").findOne({ _id: six.id as never });
    expect(Number(first?.total) + Number(second?.total)).toBe(STRIP);
    expect(await stockOf(id)).toBe(100_000);

    const [tooMuch] = await push(
      op(
        "saleReturn.create",
        returnOf(s.id, id, { unit: "tab", qty: 1000, factor: 1 }),
      ),
    );
    expect(tooMuch).toMatchObject({
      status: "rejected",
      error: "RETURN_TOO_MUCH",
    });
  });

  it("reads a return line without a factor (an older app) in the sold line's own level", async () => {
    const id = await addMedicine(100_000);
    const s = sale([stripLine(id)]);
    await push(op("sale.create", s.payload));
    const whole = returnOf(s.id, id, { unit: "strip", qty: 1000 });
    const [result] = await push(op("saleReturn.create", whole));
    expect(result.status).toBe("applied");
    expect(
      await col("returns").findOne({ _id: whole.id as never }),
    ).toMatchObject({ total: STRIP });
    expect(await stockOf(id)).toBe(100_000);
  });

  it("a full return of a rounded bill gives back exactly what was paid", async () => {
    const id = await addMedicine(100_000);
    const down = sale([stripLine(id)], { rounding: -66, tendered: 15_100 });
    await push(op("sale.create", down.payload));
    const r = returnOf(down.id, id, { unit: "strip", qty: 1000, factor: 10 });
    await push(op("saleReturn.create", r));
    expect((await col("returns").findOne({ _id: r.id as never }))?.total).toBe(
      15_100,
    );
  });

  it("a version-1 return keeps the refund its older app worked out (without the rounding)", async () => {
    const id = await addMedicine(100_000);
    const down = sale([stripLine(id)], { rounding: -66, tendered: 15_100 });
    await push(op("sale.create", down.payload));
    // An older app left the rounding out and handed back the line's price.
    const r = { ...returnOf(down.id, id, { unit: "strip", qty: 1000 }) };
    const [result] = await push(
      op("saleReturn.create", { ...r, cashBack: STRIP }, { schemaVersion: 1 }),
    );
    expect(result.status).toBe("applied");
    expect(await col("returns").findOne({ _id: r.id as never })).toMatchObject({
      total: STRIP,
      cashBack: STRIP,
      credited: 0,
    });
  });

  it("refuses a pushed return line whose qtyBase is not qty × factor", async () => {
    const id = await addMedicine(100_000);
    const s = sale([stripLine(id)]);
    await push(op("sale.create", s.payload));
    // "1 tablet" that would refund and restock the whole strip.
    const r = returnOf(s.id, id, {
      unit: "tab",
      qty: 1000,
      factor: 1,
      qtyBase: 10_000,
    });
    const [result] = await push(op("saleReturn.create", r));
    expect(result).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });
    expect(await stockOf(id)).toBe(90_000);
  });

  it("cancelling a return of tablets takes the tablets off the shelf again", async () => {
    const id = await addMedicine(100_000);
    const s = sale([stripLine(id)]);
    await push(op("sale.create", s.payload));
    const r = returnOf(s.id, id, {
      unit: "tab",
      qty: 3000,
      factor: 1,
      qtyBase: 3000,
    });
    await push(op("saleReturn.create", r));
    expect(await stockOf(id)).toBe(93_000);
    const [result] = await push(
      op("return.void", { id: r.id, reason: "", stock: [] }),
    );
    expect(result.status).toBe("applied");
    expect(await stockOf(id)).toBe(90_000);
  });
});

describe("online (prepared on the server)", () => {
  const actor = (id: string, role: Role) => ({
    id,
    role,
    storeId,
    deviceId: "online-device",
  });
  const run = (who: ReturnType<typeof actor>, type: string, input: unknown) =>
    runOnlineCommand(mongo, who, {
      operationId: randomUUID(),
      type,
      input,
    });

  it("prices a cashier's strip line from the product and cancels it in base units", async () => {
    const id = await addMedicine(100_000);
    const saleId = randomUUID();
    const result = await run(actor(cashier, "cashier"), "sale.create", {
      id: saleId,
      lines: [stripLine(id, { listPrice: 1, unitCost: 1 })],
      tendered: 20_000,
    });
    expect(result).toMatchObject({ ok: true, status: "applied" });
    const stored = await col("sales").findOne({ _id: saleId as never });
    expect(stored?.items[0]).toMatchObject({
      factor: 10,
      listPrice: STRIP,
      unitCost: 12_000,
    });
    expect(await stockOf(id)).toBe(90_000);

    const voided = await run(actor(owner, "owner"), "sale.void", {
      saleId,
      reason: "test",
    });
    expect(voided).toMatchObject({ ok: true });
    expect(await stockOf(id)).toBe(100_000);
  });

  it("takes back tablets of a strip line online", async () => {
    const id = await addMedicine(100_000);
    const saleId = randomUUID();
    await run(actor(owner, "owner"), "sale.create", {
      id: saleId,
      lines: [stripLine(id)],
      tendered: 20_000,
    });
    const retId = randomUUID();
    const result = await run(actor(owner, "owner"), "saleReturn.create", {
      id: retId,
      saleId,
      lines: [
        {
          itemIndex: 0,
          productId: id,
          productName: "Seclo 20",
          unit: "tab",
          qty: 4000,
          factor: 1,
          qtyBase: 4000,
          unitPrice: 0,
        },
      ],
    });
    expect(result).toMatchObject({ ok: true });
    expect(await col("returns").findOne({ _id: retId as never })).toMatchObject(
      { total: 6066 },
    );
    expect(await stockOf(id)).toBe(94_000);
  });
});

describe("unit.save", () => {
  it("refuses decimals on a pharmacy unit", async () => {
    const [result] = await push(
      op("unit.save", {
        code: "tab",
        name: "",
        decimals: 2,
        removed: false,
        baseVersion: 0,
      }),
    );
    expect(result).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });
  });

  it("keeps a unit used in a product's packs whole (UNIT_IN_PACKS), like the device", async () => {
    const unit = (code: string, decimals: number) =>
      op("unit.save", {
        code,
        name: code,
        decimals,
        removed: false,
        baseVersion: 0,
      });
    const [saved] = await push(unit("u_dozen", 0));
    expect(saved.status).toBe("applied");
    const [created] = await push(
      op("product.create", {
        id: randomUUID(),
        name: "Eggs by the dozen",
        unit: "pcs",
        purchasePrice: 1000,
        sellingPrice: 1200,
        packs: [{ unit: "u_dozen", base: 12 }],
        openingStock: 0,
        openingMovementId: randomUUID(),
      }),
    );
    expect(created.status).toBe("applied");

    const [loose] = await push(unit("u_dozen", 2));
    expect(loose).toMatchObject({ status: "rejected", error: "UNIT_IN_PACKS" });
    // A unit no product packs is unaffected.
    const [other] = await push(unit("u_tray", 2));
    expect(other.status).toBe("applied");
  });

  it("only looks for packs when a whole unit becomes loose (renaming kg reads no products)", async () => {
    // A record that could never be made through a command: packs in a unit that is loose. Only
    // a lookup would find it, so renaming kg proves that no lookup happens.
    const impossible = randomUUID();
    await col("products").insertOne({
      _id: impossible,
      storeId,
      name: "Impossible",
      unit: "pcs",
      packs: [{ unit: "kg", base: 10 }],
      deletedAt: null,
    } as never);
    const [renamed] = await push(
      op("unit.save", {
        code: "kg",
        name: "কেজি",
        decimals: 3,
        removed: false,
        baseVersion: 0,
      }),
    );
    expect(renamed.status).toBe("applied");
    const [again] = await push(
      op("unit.save", {
        code: "kg",
        name: "kilo",
        decimals: 2,
        removed: false,
        baseVersion: 1,
      }),
    );
    expect(again.status).toBe("applied");
    await col("products").deleteOne({ _id: impossible as never });
  });
});

describe("setting.set for the kind of shop", () => {
  let shop: string;
  let boss: string;
  const shopDevice = randomUUID();
  const pushShop = async (...ops: OpEnvelope[]) =>
    (
      await handlePush(
        mongo,
        { storeId: shop, deviceId: shopDevice },
        { deviceId: shopDevice, appVersion: "0.2.0", ops },
      )
    ).results;
  const set = (key: string, value: unknown, o: Partial<OpEnvelope> = {}) =>
    op(
      "setting.set",
      { key, value, baseVersion: 0 },
      { actorUserId: boss, deviceId: shopDevice, ...o },
    );
  const storeDoc = () => col("stores").findOne({ _id: shop as never });

  beforeAll(async () => {
    shop = await mongo.seedStore("Pharmacy");
    boss = await mongo.seedUser(shop, "owner");
  });

  it("refuses a value that is not a kind of shop", async () => {
    const [result] = await pushShop(set("store.businessType", "bakery"));
    expect(result).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });
    const [rounding] = await pushShop(
      set("store.cashRounding", { mode: "sideways", step: 100 }),
    );
    expect(rounding).toMatchObject({
      status: "rejected",
      error: "INVALID_PAYLOAD",
    });
  });

  it("refuses a pharmacy while prices are not in taka or tax is added on top", async () => {
    await pushShop(set("store.currency", "EUR"));
    const [euro] = await pushShop(set("store.businessType", "pharmacy"));
    expect(euro).toMatchObject({
      status: "rejected",
      error: "PHARMACY_NEEDS_TAKA",
    });
    await pushShop(set("store.currency", "BDT"));
    await pushShop(
      set("tax.config", {
        enabled: true,
        inclusive: false,
        defaultId: "",
        rates: [],
      }),
    );
    const [onTop] = await pushShop(set("store.businessType", "pharmacy"));
    expect(onTop).toMatchObject({
      status: "rejected",
      error: "PHARMACY_NEEDS_INCLUSIVE_TAX",
    });
    expect((await storeDoc())?.businessType).toBeUndefined();
  });

  it("mirrors the kind of shop onto the store", async () => {
    await pushShop(
      set("tax.config", {
        enabled: true,
        inclusive: true,
        defaultId: "",
        rates: [],
      }),
    );
    const [result] = await pushShop(set("store.businessType", "pharmacy"));
    expect(result.status).toBe("applied");
    expect((await storeDoc())?.businessType).toBe("pharmacy");
    expect(
      await col("settings").findOne({
        _id: `${shop}:store.businessType` as never,
      }),
    ).toMatchObject({ value: "pharmacy" });

    await pushShop(set("store.businessType", "retail"));
    expect((await storeDoc())?.businessType).toBe("retail");
  });

  it("keeps a pharmacy in taka with tax inside the prices, and sends its own value back on a refusal", async () => {
    const [became] = await pushShop(set("store.businessType", "pharmacy"));
    expect(became.status).toBe("applied");
    const [onTop] = await pushShop(
      set("tax.config", {
        enabled: true,
        inclusive: false,
        defaultId: "",
        rates: [],
      }),
    );
    expect(onTop).toMatchObject({
      status: "rejected",
      error: "PHARMACY_NEEDS_INCLUSIVE_TAX",
    });
    // The server's own value goes back, so the device puts it back.
    expect(onTop.docs?.[0]).toMatchObject({
      collection: "settings",
      doc: { id: "tax.config", value: { inclusive: true } },
    });
    const [euro] = await pushShop(set("store.currency", "EUR"));
    expect(euro).toMatchObject({
      status: "rejected",
      error: "PHARMACY_NEEDS_TAKA",
    });
    // Tax turned off is fine; a grocery shop may change anything again.
    const [off] = await pushShop(
      set("tax.config", {
        enabled: false,
        inclusive: false,
        defaultId: "",
        rates: [],
      }),
    );
    expect(off.status).toBe("applied");
    await pushShop(set("store.businessType", "retail"));
    const [later] = await pushShop(set("store.currency", "EUR"));
    expect(later.status).toBe("applied");
    await pushShop(set("store.currency", "BDT"));
  });

  it("is the owner's to change", async () => {
    const manager = await mongo.seedUser(shop, "manager");
    const [result] = await pushShop(
      set("store.businessType", "pharmacy", { actorUserId: manager }),
    );
    expect(result).toMatchObject({ status: "rejected", error: "FORBIDDEN" });
  });
});
