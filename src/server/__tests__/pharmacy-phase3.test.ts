import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { landedCosts } from "@/lib/purchase-math";
import { SHORT_LIST_DAILY_LIMIT, shortListAdvanceId } from "@/lib/short-list";
import type { OpEnvelope, PushResult } from "@/schemas/sync";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { listResource } from "../data/service";
import { runOnlineCommand } from "../online-commands";
import { serverTodaysOrder } from "../pharmacy-orders";
import { exportShop, SHOP_COLLECTIONS } from "../shop-export";
import { serverSupplierDues } from "../supplier-dues";
import { handlePull } from "../sync/pull";
import { handlePush } from "../sync/push";

vi.mock("server-only", () => ({}));

/**
 * Pharmacy mode, Phase 3, on the server: extra cost on the invoice, a due date and cross-product
 * bonus on purchases; the manager's MRP fix within 24 h of the creating purchase; the short list
 * (rows, the advance as the customer's deposit used by a later sale, the daily limit, pull gating,
 * a received purchase closing rows); and today's order online.
 */

let mongo: TestMongo;

beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const col = (name: string) => mongo.db.collection(name);

interface Shop {
  storeId: string;
  owner: string;
  manager: string;
  cashier: string;
  device: string;
}

async function newShop(): Promise<Shop> {
  const storeId = await mongo.seedStore("Pharmacy");
  return {
    storeId,
    owner: await mongo.seedUser(storeId, "owner"),
    manager: await mongo.seedUser(storeId, "manager"),
    cashier: await mongo.seedUser(storeId, "cashier"),
    device: randomUUID(),
  };
}

const idOf = (shop: Shop, role: Role) =>
  role === "owner"
    ? shop.owner
    : role === "manager"
      ? shop.manager
      : shop.cashier;

const online = (
  shop: Shop,
  role: Role,
  type: string,
  input: unknown,
  baseVersion?: number,
) =>
  runOnlineCommand(
    mongo,
    {
      id: idOf(shop, role),
      role,
      storeId: shop.storeId,
      deviceId: "online-device",
    },
    { operationId: randomUUID(), type, input, baseVersion },
  );

let clock = Date.parse("2026-12-01T10:00:00.000Z");
const tick = () => {
  clock += 1000;
  return new Date(clock).toISOString();
};

function op(
  shop: Shop,
  type: string,
  payload: unknown,
  o: Partial<OpEnvelope> = {},
): OpEnvelope {
  return {
    operationId: randomUUID(),
    type,
    schemaVersion: OP_SCHEMA_VERSION,
    payload,
    actorUserId: shop.owner,
    deviceId: shop.device,
    createdAt: tick(),
    ...o,
  };
}

async function push(shop: Shop, ...ops: OpEnvelope[]): Promise<PushResult[]> {
  const res = await handlePush(
    mongo,
    { storeId: shop.storeId, deviceId: shop.device },
    { deviceId: shop.device, appVersion: "9.9.9", ops },
  );
  return res.results;
}

// Product B: a box of 3 strips of 10 tablets, ৳455 printed on the box.
const MRP = { mrp: 45_500, mrpPer: 30 };

/** A custom medicine (its own pharmacy record) kept in batches, no stock yet. */
async function addMedicine(
  shop: Shop,
  over: { name?: string; generic?: string; threshold?: number } = {},
): Promise<string> {
  const id = randomUUID();
  const made = await online(shop, "owner", "medicine.create", {
    product: {
      id,
      name: over.name ?? "Product B",
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1500,
      lowStockThreshold: over.threshold ?? 0,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      ...MRP,
      sku: `M-${id.slice(0, 8)}`,
    },
    pharmacy: {
      catalogId: null,
      generic: over.generic ?? `generic ${id.slice(0, 4)}`,
      strength: "20 mg",
      form: "capsule",
      company: "Square",
    },
  });
  expect(made).toMatchObject({ ok: true });
  return id;
}

async function addSupplier(shop: Shop, extra: Record<string, unknown> = {}) {
  const id = randomUUID();
  const made = await online(shop, "owner", "supplier.create", {
    id,
    name: "Square Depot",
    ...extra,
  });
  expect(made).toMatchObject({ ok: true });
  return id;
}

async function addCustomer(shop: Shop) {
  const id = randomUUID();
  const made = await online(shop, "owner", "customer.create", {
    id,
    name: "Rahim",
    phone: "01711000000",
  });
  expect(made).toMatchObject({ ok: true });
  return id;
}

const batchOf = (shop: Shop, productId: string, batchNo: string) =>
  batchIdFor(
    shop.storeId,
    productId,
    batchIdentity({ batchNo, expiry: "2028-07-31" }),
  );

/** A box line: `boxes` paid (+ `free`), TP per box, its own batch. */
function boxLine(
  shop: Shop,
  productId: string,
  boxes: number,
  unitCost: number,
  over: Record<string, unknown> = {},
) {
  const batchNo = (over.batchNo as string) ?? `B-${productId.slice(0, 6)}`;
  return {
    productId,
    productName: "Product B",
    productNameBn: "",
    unit: "box",
    factor: 30,
    qty: boxes * 1000,
    freeQty: 0,
    unitCost,
    discount: 0,
    batchNo,
    expiry: "2028-07-31",
    ...MRP,
    batchId: batchOf(shop, productId, batchNo),
    ...over,
  };
}

const purchaseInput = (
  supplierId: string | null,
  lines: unknown[],
  over: Record<string, unknown> = {},
) => ({
  id: randomUUID(),
  supplierId,
  supplierName: "Square Depot",
  invoiceRef: "",
  date: "2026-12-01",
  lines,
  discount: 0,
  paid: 0,
  paymentMethod: "cash",
  ...over,
});

const balanceOf = async (collection: string, id: string) =>
  Number(
    (await col(collection).findOne({ _id: id as never }))?.balance ??
      Number.NaN,
  );

describe("purchases: extra cost, due date, cross-product bonus", () => {
  it("spreads the extra cost over the lines by value; the shares and the total add up exactly", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const b = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const lines = [boxLine(shop, a, 10, 38_250), boxLine(shop, b, 3, 40_040)];
    const input = purchaseInput(supplier, lines, {
      extraCost: 1_001,
      dueDate: "2026-12-31",
    });
    const result = await online(shop, "owner", "purchase.create", input);
    expect(result).toMatchObject({ ok: true });

    const stored = await col("purchases").findOne({ _id: input.id as never });
    const linesValue = 10 * 38_250 + 3 * 40_040;
    expect(stored?.total).toBe(linesValue + 1_001);
    expect(stored?.due).toBe(linesValue + 1_001);
    expect(stored?.extraCost).toBe(1_001);
    expect(stored?.dueDate).toBe("2026-12-31");
    const landed = ((stored?.items ?? []) as Array<{ landed: number }>).map(
      (i) => i.landed,
    );
    expect(landed).toEqual(landedCosts(lines, 0, 1_001));
    expect(landed[0] + landed[1]).toBe(linesValue + 1_001);
    // The batches carry the landed cost; the supplier owes the whole invoice.
    const batchA = await col("batches").findOne({
      _id: batchOf(shop, a, `B-${a.slice(0, 6)}`) as never,
    });
    expect(batchA?.costTotal).toBe(landed[0]);
    expect(await balanceOf("suppliers", supplier)).toBe(linesValue + 1_001);

    // Cancelling takes it all back: the supplier's due and the batches' cost.
    const voided = await online(shop, "owner", "purchase.void", {
      purchaseId: input.id,
      reason: "typo",
    });
    expect(voided).toMatchObject({ ok: true });
    expect(await balanceOf("suppliers", supplier)).toBe(0);
    const after = await col("batches").findOne({ _id: batchA?._id as never });
    expect(after?.costTotal).toBe(0);
    expect(after?.qty).toBe(0);
  });

  it("a purchase without the new fields is stored exactly as before", async () => {
    const shop = await newShop();
    const milk = randomUUID();
    expect(
      await online(shop, "owner", "product.create", {
        id: milk,
        name: "Milk",
        purchasePrice: 4000,
        sellingPrice: 5000,
        openingStock: 0,
        openingMovementId: randomUUID(),
        sku: "MILK",
      }),
    ).toMatchObject({ ok: true });
    const input = purchaseInput(null, [
      {
        productId: milk,
        productName: "Milk",
        productNameBn: "",
        unit: "pcs",
        qty: 10_000,
        unitCost: 4000,
        discount: 0,
      },
    ]);
    expect(
      await online(shop, "owner", "purchase.create", {
        ...input,
        paid: 40_000,
      }),
    ).toMatchObject({ ok: true });
    const stored = await col("purchases").findOne({ _id: input.id as never });
    expect(stored?.total).toBe(40_000);
    for (const key of ["extraCost", "dueDate", "moveBonusValue"])
      expect(stored).not.toHaveProperty(key);
    expect(stored?.items[0]).not.toHaveProperty("bonusForLine");
  });

  it("a due date before the invoice date is refused", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const result = await online(
      shop,
      "owner",
      "purchase.create",
      purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)], {
        dueDate: "2026-11-30",
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  });

  it("cross-product bonus: the free line is stored with its paid line, and takes a share of its cost when asked", async () => {
    const shop = await newShop();
    const x = await addMedicine(shop);
    const y = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const lines = [
      boxLine(shop, x, 10, 38_250),
      boxLine(shop, y, 0, 0, { freeQty: 1000, bonusForLine: 0 }),
    ];
    const input = purchaseInput(supplier, lines, { moveBonusValue: true });
    expect(await online(shop, "owner", "purchase.create", input)).toMatchObject(
      { ok: true },
    );
    const stored = await col("purchases").findOne({ _id: input.id as never });
    const items = stored?.items as Array<{
      landed: number;
      bonusForLine?: number;
    }>;
    expect(items[1].bonusForLine).toBe(0);
    expect(stored?.moveBonusValue).toBe(true);
    const expected = landedCosts(lines, 0, 0, { moveBonusValue: true });
    expect(items.map((i) => i.landed)).toEqual(expected);
    expect(expected[1]).toBeGreaterThan(0);
    // Only the paid boxes are owed.
    expect(stored?.total).toBe(382_500);
    expect(expected[0] + expected[1]).toBe(382_500);
  });

  it("a moved bonus between plain lines: both items keep their share and reprice their product", async () => {
    const shop = await newShop();
    const x = await addMedicine(shop);
    const y = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    // 10 tablets at ৳50 (factor 1, no batch) and 1 tablet free: nothing makes them "pack" lines.
    const plain = (productId: string, over: Record<string, unknown>) => ({
      productId,
      productName: "Plain",
      productNameBn: "",
      unit: "tab",
      factor: 1,
      freeQty: 0,
      discount: 0,
      ...over,
    });
    const lines = [
      plain(x, { qty: 10_000, unitCost: 5000 }),
      plain(y, { qty: 0, unitCost: 0, freeQty: 1000, bonusForLine: 0 }),
    ];
    const input = purchaseInput(supplier, lines, { moveBonusValue: true });
    expect(await online(shop, "owner", "purchase.create", input)).toMatchObject(
      { ok: true },
    );
    const stored = await col("purchases").findOne({ _id: input.id as never });
    const items = stored?.items as Array<{ landed?: number }>;
    // Before: the paid line was stored without `landed` (returns valued it at ৳500, the free one
    // at ৳45.45 more) and kept its price, while the free product took nothing.
    expect(items.map((i) => i.landed)).toEqual([45_455, 4545]);
    expect(stored?.total).toBe(50_000);
    const price = async (id: string) =>
      (await col("products").findOne({ _id: id as never }))?.purchasePrice;
    expect(await price(x)).toBe(4546);
    expect(await price(y)).toBe(4545);
  });

  it("supplier fields: TP mode, VAT, commission and companies are kept", async () => {
    const shop = await newShop();
    const supplier = await addSupplier(shop, {
      tpMode: "tpVat",
      vatBp: 240,
      companyIds: ["c-square"],
    });
    const stored = await col("suppliers").findOne({ _id: supplier as never });
    expect(stored).toMatchObject({
      tpMode: "tpVat",
      vatBp: 240,
      companyIds: ["c-square"],
    });
    expect(
      await online(
        shop,
        "owner",
        "supplier.update",
        { id: supplier, changes: { tpMode: "mrpLess", commissionBp: 1200 } },
        stored?.version,
      ),
    ).toMatchObject({ ok: true });
    expect(
      await col("suppliers").findOne({ _id: supplier as never }),
    ).toMatchObject({ tpMode: "mrpLess", commissionBp: 1200 });
  });

  it("purchases still owed by a day: overdue and due soon", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    for (const dueDate of ["2026-12-05", "2026-12-20", null])
      expect(
        await online(
          shop,
          "owner",
          "purchase.create",
          purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)], { dueDate }),
        ),
      ).toMatchObject({ ok: true });
    const page = await listResource(
      mongo.db,
      "purchases",
      { q: "", sort: "date", dueBy: "2026-12-10" } as never,
      { storeId: shop.storeId, canSeeCost: true, timeZone: "Asia/Dhaka" },
    );
    expect(page.items.map((p) => p.dueDate)).toEqual(["2026-12-05"]);
  });
});

describe("supplier dues by due date (online)", () => {
  it("the balance covers the newest purchases; their due dates say when", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const other = await addSupplier(shop);
    for (const [who, dueDate] of [
      [supplier, "2026-12-05"],
      [supplier, "2026-12-20"],
      [other, null],
    ] as const)
      expect(
        await online(
          shop,
          "owner",
          "purchase.create",
          purchaseInput(who, [boxLine(shop, a, 1, 38_250)], { dueDate }),
        ),
      ).toMatchObject({ ok: true });
    // Part of it paid: the oldest purchase is taken as paid first.
    expect(
      await online(shop, "owner", "payment.pay", {
        id: randomUUID(),
        partyId: supplier,
        amount: 38_250,
        method: "cash",
        note: "",
      }),
    ).toMatchObject({ ok: true });
    const report = await serverSupplierDues(
      mongo.db,
      { storeId: shop.storeId, canSeeCost: true, timeZone: "Asia/Dhaka" },
      Date.parse("2026-12-10T06:00:00Z"),
    );
    expect(report.total).toBe(2 * 38_250);
    const row = report.rows.find((r) => r.supplierId === supplier);
    expect(row).toMatchObject({
      balance: 38_250,
      nextDueDate: "2026-12-20",
      days: 10,
      state: "upcoming",
      overdue: 0,
    });
    expect(row?.open.map((o) => o.dueDate)).toEqual(["2026-12-20"]);
    expect(report.rows.find((r) => r.supplierId === other)?.state).toBe("none");
  });
});

describe("batch.update: the manager's MRP fix within 24 h", () => {
  async function stocked(shop: Shop) {
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const input = purchaseInput(supplier, [boxLine(shop, a, 2, 38_250)]);
    expect(await online(shop, "owner", "purchase.create", input)).toMatchObject(
      { ok: true },
    );
    const batchId = batchOf(shop, a, `B-${a.slice(0, 6)}`);
    return { productId: a, batchId, purchaseId: input.id };
  }
  const raise = async (
    shop: Shop,
    role: Role,
    s: { productId: string; batchId: string },
    reason: string,
  ) => {
    const batch = await col("batches").findOne({ _id: s.batchId as never });
    return online(
      shop,
      role,
      "batch.update",
      {
        batchId: s.batchId,
        productId: s.productId,
        changes: { mrp: Number(batch?.mrp) + 1000, mrpPer: 30 },
        reason,
        ...(reason ? { mrpFix: true } : {}),
      },
      batch?.version,
    );
  };

  it("a manager raises it within 24 h of the creating purchase, with a reason", async () => {
    const shop = await newShop();
    const s = await stocked(shop);
    expect(await raise(shop, "manager", s, "typed 445 for 455")).toMatchObject({
      ok: true,
    });
    expect(
      (await col("batches").findOne({ _id: s.batchId as never }))?.mrp,
    ).toBe(46_500);
  });

  it("without a reason, or more than 24 h after the purchase, it is the owner's alone", async () => {
    const shop = await newShop();
    const s = await stocked(shop);
    expect(await raise(shop, "manager", s, "")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    // The purchase was entered two days ago (its own record says when, not the device).
    await col("purchases").updateOne(
      { _id: s.purchaseId as never },
      {
        $set: {
          createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        },
      },
    );
    expect(await raise(shop, "manager", s, "typo")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await raise(shop, "owner", s, "new price list")).toMatchObject({
      ok: true,
    });
  });

  it("a phone set back in time cannot make a late raise look like a fix (the server's clock)", async () => {
    const shop = await newShop();
    const s = await stocked(shop);
    // The purchase was entered 47 days ago; the manager's phone dates the raise 10 h after it.
    const purchasedAt = Date.now() - 47 * 86_400_000;
    await col("purchases").updateOne(
      { _id: s.purchaseId as never },
      { $set: { createdAt: new Date(purchasedAt).toISOString() } },
    );
    const batch = await col("batches").findOne({ _id: s.batchId as never });
    const [result] = await push(
      shop,
      op(
        shop,
        "batch.update",
        {
          batchId: s.batchId,
          productId: s.productId,
          baseVersion: batch?.version,
          changes: { mrp: Number(batch?.mrp) + 1000, mrpPer: 30 },
          reason: "typo",
          mrpFix: true,
        },
        {
          actorUserId: shop.manager,
          createdAt: new Date(purchasedAt + 10 * 3_600_000).toISOString(),
        },
      ),
    );
    expect(result).toMatchObject({ status: "rejected", error: "FORBIDDEN" });
    expect(
      (await col("batches").findOne({ _id: s.batchId as never }))?.mrp,
    ).toBe(batch?.mrp);
  });

  it("a batch that did not come from a purchase is the owner's alone", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const batchNo = "OPEN-1";
    const opening = await online(shop, "owner", "stock.opening", {
      id: randomUUID(),
      lines: [
        {
          productId: a,
          factor: 30,
          qty: 1000,
          batchNo,
          expiry: "2028-07-31",
          ...MRP,
          batchId: batchOf(shop, a, batchNo),
        },
      ],
    });
    expect(opening).toMatchObject({ ok: true });
    expect(
      await raise(
        shop,
        "manager",
        { productId: a, batchId: batchOf(shop, a, batchNo) },
        "typo",
      ),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });
});

describe("the short list", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    name: "Seclo 20",
    qtyText: "2 boxes",
    ...over,
  });

  it("a cashier adds a row; the shop's first one turns on its pulls of the short list", async () => {
    const shop = await newShop();
    const before = await handlePull(mongo.db, shop.storeId, 0);
    expect(before.changes.shortList).toEqual([]);
    const input = row();
    const result = await online(shop, "cashier", "shortList.add", input);
    expect(result).toMatchObject({ ok: true });
    const stored = await col("shortList").findOne({ _id: input.id as never });
    expect(stored).toMatchObject({
      storeId: shop.storeId,
      name: "Seclo 20",
      status: "open",
      advance: 0,
      createdBy: shop.cashier,
    });
    const store = await col("stores").findOne({ _id: shop.storeId as never });
    expect(store?.hasPharmacyData).toBe(true);
    const pulled = await handlePull(mongo.db, shop.storeId, 0, 500, "9.9.9");
    expect(pulled.changes.shortList.map((d) => d.id)).toEqual([input.id]);
    // The same row again (a retry) changes nothing.
    expect(await online(shop, "cashier", "shortList.add", input)).toMatchObject(
      { ok: true },
    );
    expect(
      await col("shortList").countDocuments({ storeId: shop.storeId }),
    ).toBe(1);
  });

  it("a shop without a row is never asked for the short list on a pull", async () => {
    const shop = await newShop();
    // A row of this shop that somehow exists without the flag stays unread.
    await col("stores").updateOne(
      { _id: shop.storeId as never },
      { $inc: { syncSeq: 1 } },
    );
    await col("shortList").insertOne({
      _id: randomUUID(),
      storeId: shop.storeId,
      syncSeq: 1,
    } as never);
    const pulled = await handlePull(mongo.db, shop.storeId, 0);
    expect(pulled.changes.shortList).toEqual([]);
  });

  it("an advance is the customer's deposit, used when the item is sold to them", async () => {
    const shop = await newShop();
    const customer = await addCustomer(shop);
    const product = randomUUID();
    expect(
      await online(shop, "owner", "product.create", {
        id: product,
        name: "Ensure",
        purchasePrice: 40_000,
        sellingPrice: 50_000,
        openingStock: 5000,
        openingMovementId: randomUUID(),
        sku: "ENS",
      }),
    ).toMatchObject({ ok: true });
    const input = row({
      productId: product,
      customerId: customer,
      advance: 20_000,
    });
    expect(await online(shop, "cashier", "shortList.add", input)).toMatchObject(
      { ok: true },
    );
    const payment = await col("payments").findOne({
      _id: shortListAdvanceId(input.id) as never,
    });
    expect(payment).toMatchObject({
      partyType: "customer",
      partyId: customer,
      amount: 20_000,
    });
    expect(await balanceOf("customers", customer)).toBe(-20_000);

    // The sale uses the credit; the counter then marks the advance used.
    const saleId = randomUUID();
    const sold = await online(shop, "cashier", "sale.create", {
      id: saleId,
      customerId: customer,
      customerName: "",
      lines: [
        {
          productId: product,
          productName: "Ensure",
          productNameBn: "",
          unit: "pcs",
          qty: 1000,
          listPrice: 50_000,
          unitPrice: 50_000,
          unitCost: 0,
          discount: 0,
        },
      ],
      creditUsed: 20_000,
      tendered: 30_000,
      paymentMethod: "cash",
    });
    expect(sold).toMatchObject({ ok: true });
    expect(await balanceOf("customers", customer)).toBe(0);
    const stored = await col("shortList").findOne({ _id: input.id as never });
    expect(
      await online(
        shop,
        "cashier",
        "shortList.update",
        { id: input.id, changes: { advanceSaleId: saleId, status: "done" } },
        stored?.version,
      ),
    ).toMatchObject({ ok: true });
    expect(
      await col("shortList").findOne({ _id: input.id as never }),
    ).toMatchObject({ advanceSaleId: saleId, status: "done" });
  });

  it("an advance needs a customer of this shop", async () => {
    const shop = await newShop();
    const other = await newShop();
    const theirs = await addCustomer(other);
    expect(
      await online(
        shop,
        "cashier",
        "shortList.add",
        row({ customerId: theirs, advance: 1000 }),
      ),
    ).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(
      await online(shop, "cashier", "shortList.add", row({ advance: 1000 })),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(await balanceOf("customers", theirs)).toBe(0);
    expect(
      await col("shortList").countDocuments({ storeId: shop.storeId }),
    ).toBe(0);
  });

  it(`at most ${SHORT_LIST_DAILY_LIMIT} rows a day per person`, async () => {
    const shop = await newShop();
    const now = new Date().toISOString();
    await col("shortList").insertMany(
      Array.from({ length: SHORT_LIST_DAILY_LIMIT }, () => ({
        _id: randomUUID(),
        storeId: shop.storeId,
        createdBy: shop.cashier,
        createdAt: now,
        status: "open",
      })) as never[],
    );
    expect(await online(shop, "cashier", "shortList.add", row())).toMatchObject(
      { ok: false, code: "RATE_LIMITED" },
    );
    // Someone else may still add.
    expect(await online(shop, "manager", "shortList.add", row())).toMatchObject(
      { ok: true },
    );
  });

  it("status: open → ordered → open → done; done is final (a late move is dropped, not refused)", async () => {
    const shop = await newShop();
    const device = shop.device;
    const input = row();
    const [added] = await push(
      shop,
      op(shop, "shortList.add", {
        ...input,
        productId: null,
        catalogId: null,
        customerId: null,
        customerPhone: "",
        advance: 0,
        paymentMethod: "cash",
        companyId: null,
        note: "",
      }),
    );
    expect(added.status).toBe("applied");
    const move = async (status: string) => {
      const doc = await col("shortList").findOne({ _id: input.id as never });
      const [result] = await push(
        shop,
        op(
          shop,
          "shortList.update",
          { id: input.id, changes: { status }, baseVersion: doc?.version },
          { actorUserId: shop.cashier, deviceId: device },
        ),
      );
      expect(result.status).toBe("applied");
      return (await col("shortList").findOne({ _id: input.id as never }))
        ?.status;
    };
    expect(await move("ordered")).toBe("ordered");
    expect(await move("open")).toBe("open");
    expect(await move("done")).toBe("done");
    expect(await move("ordered")).toBe("done");
  });

  it("closing rows by hand, and a received purchase closing the rows of its products", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const b = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const forA = row({ productId: a });
    const forB = row({ productId: b });
    const free = row({ name: "Some syrup" });
    for (const r of [forA, forB, free])
      expect(await online(shop, "cashier", "shortList.add", r)).toMatchObject({
        ok: true,
      });

    const input = purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)]);
    const bought = await online(shop, "owner", "purchase.create", input);
    expect(bought).toMatchObject({ ok: true });
    // The purchase's answer carries the closed row.
    expect(
      (
        bought as { docs: Array<{ collection: string; doc: { id: string } }> }
      ).docs
        .filter((d) => d.collection === "shortList")
        .map((d) => d.doc.id),
    ).toEqual([forA.id]);
    expect(
      await col("shortList").findOne({ _id: forA.id as never }),
    ).toMatchObject({ status: "done", closedBy: input.id });
    expect(
      (await col("shortList").findOne({ _id: forB.id as never }))?.status,
    ).toBe("open");

    // A close that names a purchase which is not this shop's (or never arrived) closes nothing:
    // nothing came in, and done is final.
    const other = await newShop();
    const theirs = randomUUID();
    await col("purchases").insertOne({
      _id: theirs,
      storeId: other.storeId,
    } as never);
    expect(
      await online(shop, "cashier", "shortList.close", {
        ids: [forA.id, free.id],
        purchaseId: theirs,
      }),
    ).toMatchObject({ ok: true });
    expect(
      (await col("shortList").findOne({ _id: free.id as never }))?.status,
    ).toBe("open");
    // By hand; rows already done are left as they are.
    expect(
      await online(shop, "cashier", "shortList.close", {
        ids: [forA.id, free.id],
        purchaseId: null,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await col("shortList").findOne({ _id: free.id as never }),
    ).toMatchObject({ status: "done", closedBy: null });
    expect(
      await col("shortList").findOne({ _id: forA.id as never }),
    ).toMatchObject({ closedBy: input.id });
  });

  it("a purchase the server refuses does not close the rows the phone closed after it", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const forA = row({ productId: a });
    expect(await online(shop, "cashier", "shortList.add", forA)).toMatchObject({
      ok: true,
    });
    // A cashier's phone (no purchase.manage) received the goods offline, then closed the row.
    const purchase = purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)]);
    const [bought, closed] = await push(
      shop,
      op(
        shop,
        "purchase.create",
        { ...purchase, purchaseNo: "P-1" },
        {
          actorUserId: shop.cashier,
        },
      ),
      op(
        shop,
        "shortList.close",
        { ids: [forA.id], purchaseId: purchase.id },
        { actorUserId: shop.cashier },
      ),
    );
    expect(bought.status).toBe("rejected");
    expect(closed.status).toBe("applied");
    // The row is still wanted, and the answer sends it back as it is (the phone reopens it).
    expect(
      (await col("shortList").findOne({ _id: forA.id as never }))?.status,
    ).toBe("open");
    expect(
      (
        closed as unknown as {
          docs: Array<{ doc: { id: string; status: string } }>;
        }
      ).docs.map((d) => [d.doc.id, d.doc.status]),
    ).toEqual([[forA.id, "open"]]);
  });

  it("a purchase synced late closes only the rows that were there when it was made", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    // 10:00 the laptop (offline) receives the goods; 15:00 the counter adds Rahim's row.
    const purchase = purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)]);
    const later = row({ productId: a });
    const [added] = await push(
      shop,
      op(shop, "shortList.add", later, {
        createdAt: "2026-12-10T15:00:00.000Z",
      }),
    );
    expect(added.status).toBe("applied");
    const [bought] = await push(
      shop,
      op(
        shop,
        "purchase.create",
        { ...purchase, purchaseNo: "P-1" },
        {
          createdAt: "2026-12-10T10:00:00.000Z",
        },
      ),
    );
    expect(bought.status).toBe("applied");
    expect(
      (await col("shortList").findOne({ _id: later.id as never }))?.status,
    ).toBe("open");
  });

  it("a row asked for by catalog item only is closed by a purchase of the shop's product for it", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    await col("pharmacyProducts").updateOne(
      { _id: `${a}:ph` as never },
      { $set: { catalogId: "cat-napa" } },
    );
    const asked = row({ catalogId: "cat-napa", name: "Napa" });
    const other = row({ catalogId: "cat-other", name: "Other" });
    for (const r of [asked, other])
      expect(await online(shop, "cashier", "shortList.add", r)).toMatchObject({
        ok: true,
      });
    const input = purchaseInput(supplier, [boxLine(shop, a, 1, 38_250)]);
    expect(await online(shop, "owner", "purchase.create", input)).toMatchObject(
      { ok: true },
    );
    expect(
      await col("shortList").findOne({ _id: asked.id as never }),
    ).toMatchObject({ status: "done", closedBy: input.id });
    expect(
      (await col("shortList").findOne({ _id: other.id as never }))?.status,
    ).toBe("open");
  });

  it("the short list is part of the shop's export", async () => {
    expect(SHOP_COLLECTIONS).toContain("shortList");
    const shop = await newShop();
    expect(await online(shop, "cashier", "shortList.add", row())).toMatchObject(
      { ok: true },
    );
    const lines: string[] = [];
    const result = await exportShop(mongo.db, shop.storeId, async (line) => {
      lines.push(line);
    });
    expect(result.counts.shortList).toBe(1);
  });
});

describe("today's order (online)", () => {
  it("groups the reorder list and the short list by company, in boxes", async () => {
    const shop = await newShop();
    // Two brands of one generic, both low: both listed. A third generic with one brand in stock
    // above its threshold covers its low brand.
    const seclo = await addMedicine(shop, {
      name: "Seclo 20",
      generic: "omeprazole",
      threshold: 30_000,
    });
    const losec = await addMedicine(shop, {
      name: "Losectil 20",
      generic: "omeprazole",
      threshold: 30_000,
    });
    const napa = await addMedicine(shop, {
      name: "Napa",
      generic: "paracetamol",
      threshold: 30_000,
    });
    const ace = await addMedicine(shop, {
      name: "Ace",
      generic: "paracetamol",
      threshold: 30_000,
    });
    const supplier = await addSupplier(shop);
    expect(
      await online(
        shop,
        "owner",
        "purchase.create",
        purchaseInput(supplier, [boxLine(shop, ace, 5, 10_000)], {
          paid: 50_000,
        }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await online(shop, "cashier", "shortList.add", {
        id: randomUUID(),
        productId: napa,
        name: "Napa",
        qtyText: "",
        qtyBase: 60_000,
      }),
    ).toMatchObject({ ok: true });

    const order = await serverTodaysOrder(mongo.db, {
      storeId: shop.storeId,
      canSeeCost: false,
      timeZone: "Asia/Dhaka",
    });
    expect(order.reorder.map((l) => l.productId).sort()).toEqual(
      [seclo, losec].sort(),
    );
    // 2 × 30 tablets wanted = 60 tablets: 2 boxes of 30.
    expect(order.reorder.every((l) => l.boxes === 2)).toBe(true);
    expect(order.shortList.map((r) => r.productId)).toEqual([napa]);
    expect(order.groups).toHaveLength(1);
    expect(order.groups[0].companyName).toBe("Square");
    expect(order.groups[0].lines.map((l) => l.name)).toEqual([
      "Losectil 20",
      "Napa",
      "Seclo 20",
    ]);
  });

  it("a shop with no pharmacy data answers from its store record alone", async () => {
    const shop = await newShop();
    const order = await serverTodaysOrder(mongo.db, {
      storeId: shop.storeId,
      canSeeCost: false,
      timeZone: "Asia/Dhaka",
    });
    expect(order.groups).toEqual([]);
  });
});
