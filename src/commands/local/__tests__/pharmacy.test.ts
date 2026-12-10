import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { applyServerDocs } from "@/db/local/apply-server";
import { StoreDB } from "@/db/local/db";
import type { OutboxOp } from "@/db/local/types";
import { newId } from "@/lib/ids";
import { summarize } from "@/reports/compute";
import type { WireDoc } from "@/schemas/sync";
import { undoLocalEffects } from "@/sync/undo";
import { runCommand } from "../run";

/**
 * Pharmacy mode on one device, no server: pack levels move stock in base units everywhere (sale,
 * cancellation, return, overlays, undo, reports), MRP products derive their selling price, and the
 * guards on units, packs and the business type hold. Grocery behaviour is checked alongside.
 */

const ctx = (deviceId: string) => ({
  storeId: "store-1",
  actorUserId: "owner-1",
  role: "owner" as const,
  deviceId,
});

async function device() {
  const db = new StoreDB(`pharmacy-${newId()}`);
  return { db, ctx: ctx(newId()) };
}
type Device = Awaited<ReturnType<typeof device>>;

/** A box of 3 strips of 10 tablets, printed ৳455 for the box (30 tablets); ৳10 a tablet to buy. */
async function medicine(d: Device, extra: Record<string, unknown> = {}) {
  const id = newId();
  await runCommand(d.db, d.ctx, "product.create", {
    id,
    name: "Napa Extra",
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    mrp: 45_500,
    mrpPer: 30,
    purchasePrice: 1_000,
    sellingPrice: 1, // derived from the MRP
    openingStock: 100_000, // 100 tablets
    openingMovementId: newId(),
    ...extra,
  });
  return id;
}

async function grocery(d: Device, stock = 10_000) {
  const id = newId();
  await runCommand(d.db, d.ctx, "product.create", {
    id,
    name: "Milk",
    sellingPrice: 5_000,
    purchasePrice: 4_000,
    openingStock: stock,
    openingMovementId: newId(),
  });
  return id;
}

const stripLine = (productId: string, qty = 1_000, unitPrice = 15_166) => ({
  productId,
  productName: "Napa Extra",
  unit: "strip",
  qty,
  factor: 10,
  listPrice: 15_166,
  unitPrice,
  unitCost: 1_000, // (per tablet: the device makes it per strip)
  discount: 0,
});

const milkLine = (productId: string, qty = 1_000) => ({
  productId,
  productName: "Milk",
  unit: "pcs",
  qty,
  listPrice: 5_000,
  unitPrice: 5_000,
  unitCost: 4_000,
  discount: 0,
});

async function sell(
  d: Device,
  lines: unknown[],
  extra: Record<string, unknown> = {},
) {
  const id = newId();
  await runCommand(d.db, d.ctx, "sale.create", {
    id,
    lines,
    tendered: 10_000_000,
    ...extra,
  });
  return id;
}

const stock = async (d: Device, id: string) =>
  (await d.db.products.get(id))?.stock;
const lastOp = async (d: Device) => (await d.db.outbox.toArray()).at(-1);

describe("MRP products", () => {
  it("derive the selling price per base unit from the MRP, on create and on edit", async () => {
    const d = await device();
    const id = await medicine(d);
    expect((await d.db.products.get(id))?.sellingPrice).toBe(1_516);
    expect((await lastOp(d))?.payload).toMatchObject({ sellingPrice: 1_516 });

    await runCommand(d.db, d.ctx, "product.update", {
      id,
      changes: { mrp: 45_000 },
    });
    expect((await d.db.products.get(id))?.sellingPrice).toBe(1_500);
    // The edit carries it, so the server and the overlays agree.
    expect((await lastOp(d))?.payload).toMatchObject({
      changes: { mrp: 45_000, sellingPrice: 1_500 },
    });
  });

  it("finds a medicine by its aliases (generic name, company)", async () => {
    const d = await device();
    const id = await medicine(d, { aliases: "Paracetamol Beximco" });
    const p = await d.db.products.get(id);
    expect(p?.searchWords).toEqual(
      expect.arrayContaining(["paracetamol", "beximco"]),
    );
  });

  it("refuse packs in a unit sold in parts, and an MRP for more than the biggest level", async () => {
    const d = await device();
    await expect(
      medicine(d, {
        packs: [
          { unit: "strip", base: 10 },
          { unit: "kg", base: 30 },
        ],
      }),
    ).rejects.toThrow("CONFLICT:packWhole");

    const id = await medicine(d);
    await expect(
      runCommand(d.db, d.ctx, "product.update", {
        id,
        changes: { mrpPer: 60 },
      }),
    ).rejects.toThrow("CONFLICT:mrpPer");
  });

  it("keep their base unit once stock has moved; a grocery item still may change it", async () => {
    const d = await device();
    const id = await medicine(d);
    await expect(
      runCommand(d.db, d.ctx, "product.update", {
        id,
        changes: { unit: "cap" },
      }),
    ).rejects.toThrow("CONFLICT:UNIT_LOCKED");

    // No stock and no movement yet: the unit may still be fixed.
    const fresh = await medicine(d, { openingStock: 0 });
    await runCommand(d.db, d.ctx, "product.update", {
      id: fresh,
      changes: { unit: "cap" },
    });
    expect((await d.db.products.get(fresh))?.unit).toBe("cap");

    const milk = await grocery(d);
    await runCommand(d.db, d.ctx, "product.update", {
      id: milk,
      changes: { unit: "litre" },
    });
    expect((await d.db.products.get(milk))?.unit).toBe("litre");
  });
});

describe("units", () => {
  it("a pharmacy unit is always whole; a unit used in packs cannot become loose", async () => {
    const d = await device();
    await expect(
      runCommand(d.db, d.ctx, "unit.save", {
        code: "tab",
        name: "",
        decimals: 2,
      }),
    ).rejects.toThrow();

    const code = `u_${newId().replace(/-/g, "")}`;
    await runCommand(d.db, d.ctx, "unit.save", {
      code,
      name: "পাতা",
      decimals: 0,
    });
    await medicine(d, {
      packs: [
        { unit: code, base: 10 },
        { unit: "box", base: 30 },
      ],
    });
    await expect(
      runCommand(d.db, d.ctx, "unit.save", {
        code,
        name: "পাতা",
        decimals: 2,
      }),
    ).rejects.toThrow("CONFLICT:UNIT_IN_PACKS");
    // A grocery unit nobody packs in still can.
    await runCommand(d.db, d.ctx, "unit.save", {
      code: "meter",
      name: "",
      decimals: 3,
    });
  });

  it("renaming a unit that is already loose never reads the products", async () => {
    const d = await device();
    const scan = vi.spyOn(d.db.products, "filter");
    await runCommand(d.db, d.ctx, "unit.save", {
      code: "kg",
      name: "কেজি",
      decimals: 3,
    });
    expect(scan).not.toHaveBeenCalled();
    // Whole to loose is still checked.
    await runCommand(d.db, d.ctx, "unit.save", {
      code: "pcs",
      name: "",
      decimals: 2,
    });
    expect(scan).toHaveBeenCalled();
  });
});

describe("settings", () => {
  const set = (d: Device, key: string, value: unknown) =>
    runCommand(d.db, d.ctx, "setting.set", { key, value });

  it("refuse a value of the wrong shape for the pharmacy keys; other keys take any JSON", async () => {
    const d = await device();
    await expect(set(d, "store.businessType", "bakery")).rejects.toThrow();
    await expect(
      set(d, "store.cashRounding", { mode: "up", step: 100 }),
    ).rejects.toThrow();
    await expect(
      set(d, "pharmacy.policy", { defaultDiscountBp: 20_000 }),
    ).rejects.toThrow();
    await set(d, "store.cashRounding", { mode: "nearestCapped", step: 100 });
    await set(d, "pharmacy.policy", { defaultDiscountBp: 500 });
    await set(d, "anything.else", { free: ["form", 1] });
    expect(await d.db.settings.count()).toBe(3);
  });

  it("becoming a pharmacy needs taka and tax inside the prices", async () => {
    const d = await device();
    await set(d, "store.currency", "EUR");
    await expect(set(d, "store.businessType", "pharmacy")).rejects.toThrow(
      "CONFLICT:pharmacyNeedsTaka",
    );
    await set(d, "store.currency", "BDT");
    await set(d, "tax.config", {
      enabled: true,
      inclusive: false,
      defaultId: "",
      rates: [],
    });
    await expect(set(d, "store.businessType", "pharmacy")).rejects.toThrow(
      "CONFLICT:pharmacyNeedsInclusiveTax",
    );
    await set(d, "tax.config", {
      enabled: true,
      inclusive: true,
      defaultId: "",
      rates: [],
    });
    await set(d, "store.businessType", "pharmacy");
    expect((await d.db.settings.get("store.businessType"))?.value).toBe(
      "pharmacy",
    );
    // While it is a pharmacy, neither may change: the bill would go above the printed MRP.
    await expect(set(d, "store.currency", "EUR")).rejects.toThrow(
      "CONFLICT:pharmacyNeedsTaka",
    );
    await expect(
      set(d, "tax.config", {
        enabled: true,
        inclusive: false,
        defaultId: "",
        rates: [],
      }),
    ).rejects.toThrow("CONFLICT:pharmacyNeedsInclusiveTax");
    expect((await d.db.settings.get("store.currency"))?.value).toBe("BDT");
    // Tax off is fine.
    await set(d, "tax.config", {
      enabled: false,
      inclusive: false,
      defaultId: "",
      rates: [],
    });
    // Going back to retail is always allowed, and then anything goes again.
    await set(d, "store.businessType", "retail");
    await set(d, "store.currency", "EUR");
  });
});

describe("selling in pack levels", () => {
  it("moves stock by qty × factor, keeps the level on the line, and costs it per strip", async () => {
    const d = await device();
    const napa = await medicine(d);
    const milk = await grocery(d);
    const saleId = await sell(d, [stripLine(napa, 2_000), milkLine(milk)]);

    expect(await stock(d, napa)).toBe(80_000); // 100 − 2 strips of 10
    expect(await stock(d, milk)).toBe(9_000);
    const items = (
      await d.db.saleItems.where("saleId").equals(saleId).toArray()
    ).sort((a, b) => a.id.localeCompare(b.id));
    expect(items[0]).toMatchObject({
      unit: "strip",
      qty: 2_000,
      factor: 10,
      unitCost: 10_000,
      lineTotal: 30_332,
      priceRef: { batchId: null, mrp: 45_500, mrpPer: 30 },
    });
    // A grocery line is stored exactly as before: no factor, no MRP.
    expect(items[1]).not.toHaveProperty("factor");
    expect(items[1]).not.toHaveProperty("priceRef");
    expect(items[1].unitCost).toBe(4_000);

    const moved = await d.db.stockMovements
      .where("id")
      .startsWith(`${saleId}:`)
      .toArray();
    expect(moved.map((m) => m.qtyDelta).sort((a, b) => a - b)).toEqual([
      -20_000, -1_000,
    ]);
    // The payload names the MRP the line was priced from.
    expect((await lastOp(d))?.payload).toMatchObject({
      lines: [{ factor: 10, priceRef: { mrp: 45_500, mrpPer: 30 } }, {}],
    });
  });

  it("refuses a line priced above its MRP", async () => {
    const d = await device();
    const napa = await medicine(d);
    await expect(sell(d, [stripLine(napa, 1_000, 15_167)])).rejects.toThrow(
      "CONFLICT:ABOVE_MRP",
    );
    expect(await stock(d, napa)).toBe(100_000);
    expect(await d.db.sales.count()).toBe(0);
  });

  it("a cancellation puts the base units back", async () => {
    const d = await device();
    const napa = await medicine(d);
    const saleId = await sell(d, [stripLine(napa, 2_000)]);
    await runCommand(d.db, d.ctx, "sale.void", { saleId, reason: "mistake" });
    expect(await stock(d, napa)).toBe(100_000);
    expect((await lastOp(d))?.payload).toMatchObject({
      lines: [{ productId: napa, qty: 20_000 }],
    });
  });

  it("undoing a refused sale gives the base units back", async () => {
    const d = await device();
    const napa = await medicine(d);
    await sell(d, [stripLine(napa, 3_000)]);
    expect(await stock(d, napa)).toBe(70_000);
    await undoLocalEffects(d.db, (await lastOp(d)) as OutboxOp);
    expect(await stock(d, napa)).toBe(100_000);
  });

  it("an unsynced sale stays on top of the server's stock in base units", async () => {
    const d = await device();
    const napa = await medicine(d);
    await sell(d, [stripLine(napa, 2_000)]);
    const local = await d.db.products.get(napa);
    // The server has the product (with its opening stock) but not the sale yet.
    const server = {
      ...local,
      stock: 100_000,
      version: 1,
      syncSeq: 5,
    } as unknown as WireDoc;
    await d.db.transaction("rw", d.db.tables, () =>
      applyServerDocs(d.db, "products", [server]),
    );
    expect(await stock(d, napa)).toBe(80_000);
  });
});

describe("returns in base units", () => {
  const tabsBack = (productId: string, qty: number) => ({
    itemIndex: 0,
    productId,
    productName: "Napa Extra",
    unit: "tab",
    qty,
    factor: 1,
    qtyBase: qty,
    unitPrice: 1_516,
  });

  it("a strip comes back as 4 tablets and then 6, and the refunds add up to what it cost", async () => {
    const d = await device();
    const napa = await medicine(d);
    const saleId = await sell(d, [stripLine(napa)]);
    expect(await stock(d, napa)).toBe(90_000);

    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [tabsBack(napa, 4_000)],
    });
    expect(await stock(d, napa)).toBe(94_000);
    // More than the 6 tablets left is refused.
    await expect(
      runCommand(d.db, d.ctx, "saleReturn.create", {
        id: newId(),
        saleId,
        lines: [tabsBack(napa, 7_000)],
      }),
    ).rejects.toThrow("RETURN_TOO_MUCH");
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [tabsBack(napa, 6_000)],
    });
    expect(await stock(d, napa)).toBe(100_000);

    const returns = (await d.db.returns.toArray()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    expect(returns.map((r) => r.total)).toEqual([6_066, 9_100]);
    expect(returns[0].lines[0]).toMatchObject({
      unit: "tab",
      qty: 4_000,
      factor: 1,
      qtyBase: 4_000,
      amount: 6_066,
    });
  });

  it("an unsynced return overlays the server's stock in base units, and undoing it takes it back", async () => {
    const d = await device();
    const napa = await medicine(d);
    const saleId = await sell(d, [stripLine(napa)]);
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [tabsBack(napa, 4_000)],
    });
    const server = {
      ...(await d.db.products.get(napa)),
      stock: 100_000,
      version: 1,
      syncSeq: 5,
    } as unknown as WireDoc;
    await d.db.transaction("rw", d.db.tables, () =>
      applyServerDocs(d.db, "products", [server]),
    );
    expect(await stock(d, napa)).toBe(94_000); // 100 − 10 + 4
    await undoLocalEffects(d.db, (await lastOp(d)) as OutboxOp);
    expect(await stock(d, napa)).toBe(90_000);
  });

  it("a line returned without a level comes back in the level it was sold in", async () => {
    const d = await device();
    const napa = await medicine(d);
    const saleId = await sell(d, [stripLine(napa, 2_000)]);
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [
        {
          itemIndex: 0,
          productId: napa,
          productName: "Napa Extra",
          unit: "strip",
          qty: 1_000,
          unitPrice: 15_166,
        },
      ],
    });
    expect(await stock(d, napa)).toBe(90_000);
    // Spelled out on the payload, so the server and the overlays need not guess.
    expect((await lastOp(d))?.payload).toMatchObject({
      lines: [{ factor: 10, qtyBase: 10_000, amount: 15_166 }],
    });
  });

  it("returning a whole rounded bill gives back exactly what was paid", async () => {
    const d = await device();
    const napa = await medicine(d);
    const other = await medicine(d, { name: "Seclo", mrp: 10_612, mrpPer: 1 });
    // Example J: 45 500 + 15 166 + 10 612 = 71 278, rounded down to 71 200.
    const saleId = await sell(
      d,
      [
        {
          ...stripLine(napa),
          unit: "box",
          factor: 30,
          listPrice: 45_500,
          unitPrice: 45_500,
        },
        stripLine(napa),
        {
          ...stripLine(other),
          factor: 1,
          unit: "tab",
          listPrice: 10_612,
          unitPrice: 10_612,
        },
      ],
      { rounding: -78 },
    );
    expect((await d.db.sales.get(saleId))?.total).toBe(71_200);
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [0, 1, 2].map((itemIndex) => ({
        itemIndex,
        productId: itemIndex === 2 ? other : napa,
        productName: "x",
        unit: ["box", "strip", "tab"][itemIndex],
        qty: 1_000,
        unitPrice: 1,
      })),
    });
    // (Each line came back in its own level: 1 box, 1 strip, 1 tablet.)
    const ret = (await d.db.returns.toArray())[0];
    expect(ret.total).toBe(71_200);
    expect(await stock(d, napa)).toBe(100_000);
    expect(await stock(d, other)).toBe(100_000);
  });

  it("a grocery return is stored and moves stock exactly as before", async () => {
    const d = await device();
    const milk = await grocery(d);
    const saleId = await sell(d, [milkLine(milk, 2_000)]);
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [{ ...milkLine(milk), itemIndex: 0 }],
    });
    expect(await stock(d, milk)).toBe(9_000);
    const line = (await d.db.returns.toArray())[0].lines[0];
    expect(line).not.toHaveProperty("factor");
    expect(line).not.toHaveProperty("qtyBase");
    expect(line.amount).toBe(5_000);
  });

  it("the reports count base units: sold strips and returned tablets add up", async () => {
    const d = await device();
    const napa = await medicine(d);
    const saleId = await sell(d, [stripLine(napa, 2_000)]);
    await runCommand(d.db, d.ctx, "saleReturn.create", {
      id: newId(),
      saleId,
      lines: [tabsBack(napa, 4_000)],
    });
    const sale = await d.db.sales.get(saleId);
    const items = await d.db.saleItems.where("saleId").equals(saleId).toArray();
    const withItems = { ...sale, items } as never;
    const day = (sale?.createdAt ?? "").slice(0, 10);
    const summary = summarize({
      range: { from: "2000-01-01", to: "2999-12-31" },
      timeZone: "UTC",
      sales: [withItems],
      returns: await d.db.returns.toArray(),
      expenses: [],
      purchases: [],
      findSale: () => withItems,
      categoryOf: () => null,
      unitOf: () => "tab",
    });
    expect(day).not.toBe("");
    expect(summary.byProduct[0]).toMatchObject({
      unit: "tab",
      soldQty: 20_000,
      returnedQty: 4_000,
      qty: 16_000,
    });
    // Cost: 2 strips at 10 000 each, less 4 tablets at 1 000.
    expect(summary.cost).toBe(16_000);
  });
});
