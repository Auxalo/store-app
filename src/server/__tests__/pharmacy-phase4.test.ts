import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import { batchIdentity, batchIdFor, quarantineBatchId } from "@/lib/batches";
import { settlementIds } from "@/lib/company-returns";
import { addDays, todayYmd } from "@/lib/expiry";
import type { OpEnvelope, PushResult } from "@/schemas/sync";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { serverCash } from "../cash";
import { countInfo } from "../count-devices";
import { getRecord, listResource, type Viewer } from "../data/service";
import { runOnlineCommand } from "../online-commands";
import {
  serverCompanyReturns,
  serverInspection,
  serverLosses,
  serverMoneyStuck,
} from "../pharmacy-returns";
import { exportShop } from "../shop-export";
import { handlePush } from "../sync/push";
import { verifyStock } from "../verify-stock";

vi.mock("server-only", () => ({}));

/**
 * Pharmacy mode, Phase 4, on the server: company returns settled over time (credit, cash,
 * replacement goods, write-off) and cancelled; the full stock count; invoice-less returns;
 * exchanges; clearance discounts as policy; and the reports about them. Whatever happens, the
 * stock caches must still add up from their movements (`verifyStock`).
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
const NEAR = addDays(TODAY, 40);
const FAR = addDays(TODAY, 700);

const col = (name: string) =>
  mongo.db.collection<Record<string, unknown>>(name);
const doc = (name: string, id: string) =>
  col(name).findOne({ _id: id as never });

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

const viewer = (shop: Shop): Viewer => ({
  storeId: shop.storeId,
  canSeeCost: true,
  canSeePatients: true,
  timeZone: TZ,
});

const online = (
  shop: Shop,
  type: string,
  input: unknown,
  role: Role = "owner",
  baseVersion?: number,
) =>
  runOnlineCommand(
    mongo,
    {
      id:
        role === "owner"
          ? shop.owner
          : role === "manager"
            ? shop.manager
            : shop.cashier,
      role,
      storeId: shop.storeId,
      deviceId: "online-device",
    },
    { operationId: randomUUID(), type, input, baseVersion },
  );

const ok = async (
  shop: Shop,
  type: string,
  input: unknown,
  role: Role = "owner",
  baseVersion?: number,
) => {
  const result = await online(shop, type, input, role, baseVersion);
  expect(result, `${type}: ${JSON.stringify(result)}`).toMatchObject({
    ok: true,
  });
};

const op = (
  shop: Shop,
  type: string,
  payload: unknown,
  o: Partial<OpEnvelope> = {},
): OpEnvelope => ({
  operationId: randomUUID(),
  type,
  schemaVersion: OP_SCHEMA_VERSION,
  payload,
  actorUserId: shop.owner,
  deviceId: shop.device,
  createdAt: new Date().toISOString(),
  ...o,
});

async function push(shop: Shop, ...ops: OpEnvelope[]): Promise<PushResult[]> {
  const device = ops[0].deviceId;
  const res = await handlePush(
    mongo,
    { storeId: shop.storeId, deviceId: device },
    { deviceId: device, appVersion: "9.9.9", ops },
  );
  return res.results;
}

async function addMedicine(shop: Shop, name = "Seclo 20", company = "Square") {
  const id = randomUUID();
  await ok(shop, "medicine.create", {
    product: {
      id,
      name,
      unit: "tab",
      purchasePrice: 500,
      sellingPrice: 700,
      lowStockThreshold: 0,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      mrp: 700,
      mrpPer: 1,
      sku: `M-${id.slice(0, 8)}`,
    },
    pharmacy: {
      catalogId: null,
      generic: "omeprazole",
      strength: "20 mg",
      form: "capsule",
      company,
    },
  });
  return id;
}

async function addSupplier(shop: Shop) {
  const id = randomUUID();
  await ok(shop, "supplier.create", { id, name: "Square Depot" });
  return id;
}

const batchId = (
  shop: Shop,
  productId: string,
  batchNo: string,
  expiry: string,
) => batchIdFor(shop.storeId, productId, batchIdentity({ batchNo, expiry }));

/** Buys `boxes` boxes at ৳150 (৳5 a tablet) on credit, into one batch. */
async function buy(
  shop: Shop,
  productId: string,
  supplierId: string,
  batchNo: string,
  expiry: string,
  boxes = 10,
) {
  const id = randomUUID();
  const batch = batchId(shop, productId, batchNo, expiry);
  await ok(shop, "purchase.create", {
    id,
    supplierId,
    supplierName: "Square Depot",
    invoiceRef: "",
    date: TODAY,
    lines: [
      {
        productId,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "box",
        factor: 30,
        qty: boxes * 1000,
        freeQty: 0,
        unitCost: 15_000,
        discount: 0,
        batchNo,
        expiry,
        mrp: 700,
        mrpPer: 1,
        batchId: batch,
      },
    ],
    discount: 0,
    paid: 0,
    paymentMethod: "cash",
  });
  return { id, batch };
}

/** `tabs` tablets going back, by the strip. */
const backLine = (
  productId: string,
  batch: string | null,
  strips: number,
  reason = "expired",
) => ({
  itemIndex: 0,
  productId,
  productName: "Seclo 20",
  productNameBn: "",
  unit: "strip",
  factor: 10,
  qty: strips * 1000,
  qtyBase: strips * 10_000,
  unitCost: 0,
  batchId: batch,
  reason,
});

const returnInput = (
  supplierId: string,
  lines: unknown[],
  over: Record<string, unknown> = {},
) => ({
  id: randomUUID(),
  supplierId,
  lines,
  settlement: "later",
  notes: "",
  companyName: "Square",
  ...over,
});

/** A shop that bought 10 boxes on credit and sent 20 strips (৳1,000 at cost) back, to settle later. */
async function withReturn() {
  const shop = await newShop();
  const product = await addMedicine(shop);
  const supplier = await addSupplier(shop);
  const bought = await buy(shop, product, supplier, "S-1", EXPIRED);
  const input = returnInput(supplier, [backLine(product, bought.batch, 20)], {
    repName: "Karim",
    slipNo: "77",
  });
  await ok(shop, "purchaseReturn.create", input);
  return { shop, product, supplier, bought, returnId: input.id };
}

const settle = (returnId: string, over: Record<string, unknown>) => ({
  id: randomUUID(),
  returnId,
  credited: 0,
  cashBack: 0,
  method: "cash",
  writeOff: 0,
  notes: "",
  ...over,
});

const balance = async (id: string) =>
  Number((await doc("suppliers", id))?.balance);
const stockOf = async (id: string) =>
  Number((await doc("products", id))?.stock);
const drawer = async (shop: Shop) =>
  serverCash(mongo.db, shop.storeId, TODAY, TZ);
const clean = async (shop: Shop) =>
  expect(
    (await verifyStock(mongo.db, shop.storeId)).mismatches,
    "stock caches add up from their movements",
  ).toEqual([]);

const replacement = (
  shop: Shop,
  productId: string,
  value: number,
  strips = 10,
) => ({
  value,
  date: TODAY,
  lines: [
    {
      productId,
      productName: "Seclo 20",
      productNameBn: "",
      unit: "strip",
      factor: 10,
      freeQty: strips * 1000,
      tp: 5_000,
      batchNo: "NEW-1",
      expiry: FAR,
      mrp: 700,
      mrpPer: 1,
      batchId: batchId(shop, productId, "NEW-1", FAR),
    },
  ],
});

describe("a company return from the builder", () => {
  it("leaves its batch at the batch's average cost; settled later, it moves no money", async () => {
    const { shop, product, supplier, bought, returnId } = await withReturn();
    const ret = await doc("returns", returnId);
    expect(ret).toMatchObject({
      kind: "purchase",
      refId: "",
      partyId: supplier,
      partyName: "Square Depot",
      settlement: "later",
      total: 100_000,
      cashBack: 0,
      credited: 0,
      repName: "Karim",
      slipNo: "77",
      companyName: "Square",
    });
    expect(ret?.returnNo).toMatch(/^PR/);
    expect(await stockOf(product)).toBe(100_000);
    expect(await doc("batches", bought.batch)).toMatchObject({
      qty: 100_000,
      costTotal: 50_000,
      costQty: 100_000,
    });
    expect(await balance(supplier)).toBe(150_000);
    expect(await doc("stockMovements", `${returnId}:m0`)).toMatchObject({
      type: "purchase_return",
      batchId: bought.batch,
      costDelta: -100_000,
    });
    await clean(shop);
  });

  it("sends back what waits in the quarantine twin (row 57), and the value is the server's own", async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const { batch } = await buy(shop, product, supplier, "S-1", EXPIRED);
    const twin = quarantineBatchId(shop.storeId, product, batch);
    await ok(shop, "batch.transfer", {
      id: randomUUID(),
      productId: product,
      fromBatchId: batch,
      toBatchId: twin,
      newBatch: {
        batchId: twin,
        batchNo: "S-1",
        expiry: EXPIRED,
        quarantineOf: batch,
        status: "quarantined",
      },
      qty: 100_000,
    });
    const input = returnInput(supplier, [
      { ...backLine(product, twin, 10), amount: 9_999_999 },
    ]);
    await ok(shop, "purchaseReturn.create", input);
    expect((await doc("returns", input.id))?.total).toBe(50_000);
    expect(await doc("batches", twin)).toMatchObject({ qty: 0, costTotal: 0 });
    expect(await doc("batches", batch)).toMatchObject({ qty: 200_000 });
    await clean(shop);
  });

  it("another product's batch: refused online, to the pool (audited nowhere else) from a phone", async () => {
    const shop = await newShop();
    const a = await addMedicine(shop, "A");
    const b = await addMedicine(shop, "B");
    const supplier = await addSupplier(shop);
    const boughtB = await buy(shop, b, supplier, "B-1", EXPIRED);
    await buy(shop, a, supplier, "A-1", EXPIRED);
    const input = returnInput(supplier, [backLine(a, boughtB.batch, 1)]);
    expect(await online(shop, "purchaseReturn.create", input)).toMatchObject({
      ok: false,
      code: "INVALID_BATCH",
    });
    const [pushed] = await push(
      shop,
      op(shop, "purchaseReturn.create", { ...input, returnNo: "PR-A-1" }),
    );
    expect(pushed.status).toBe("applied");
    expect(await doc("batches", boughtB.batch)).toMatchObject({ qty: 300_000 });
    expect(await stockOf(a)).toBe(290_000);
    await clean(shop);
  });

  it("a phone's return of more than the batch holds is kept (row 59)", async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const { batch } = await buy(shop, product, supplier, "S-1", EXPIRED, 1);
    const [pushed] = await push(
      shop,
      op(shop, "purchaseReturn.create", {
        ...returnInput(supplier, [backLine(product, batch, 4)]),
        returnNo: "PR-A-9",
      }),
    );
    expect(pushed.status).toBe("applied");
    expect(await doc("batches", batch)).toMatchObject({ qty: -10_000 });
    await clean(shop);
  });

  it("a cashier may not make one, nor settle one", async () => {
    const { shop, product, supplier, bought, returnId } = await withReturn();
    for (const [type, input] of [
      [
        "purchaseReturn.create",
        returnInput(supplier, [backLine(product, bought.batch, 1)]),
      ],
      ["purchaseReturn.settle", settle(returnId, { cashBack: 100 })],
    ] as const)
      expect(await online(shop, type, input, "cashier")).toMatchObject({
        ok: false,
        code: "FORBIDDEN",
      });
  });
});

describe("settling a company return", () => {
  it("credit, cash and a write-off in parts (rows 53, 55, 56): due, drawer and what is stuck", async () => {
    const { shop, supplier, returnId } = await withReturn();
    const before = await drawer(shop);
    expect((await serverMoneyStuck(mongo.db, viewer(shop))).total).toBe(
      100_000,
    );

    const credit = settle(returnId, { credited: 60_000 });
    await ok(shop, "purchaseReturn.settle", credit, "manager");
    expect(await balance(supplier)).toBe(90_000);
    expect(await doc("ledgerEntries", settlementIds.ledger(credit.id))).toEqual(
      expect.objectContaining({ refType: "return_settlement" }),
    );
    expect((await serverMoneyStuck(mongo.db, viewer(shop))).total).toBe(40_000);

    const rest = settle(returnId, { cashBack: 25_000, writeOff: 15_000 });
    await ok(shop, "purchaseReturn.settle", rest);
    const after = await drawer(shop);
    expect(after.expected - before.expected).toBe(25_000);
    // A bKash one does not touch the drawer (settled beyond the value: the company gave more).
    await ok(
      shop,
      "purchaseReturn.settle",
      settle(returnId, { cashBack: 7_000, method: "bkash" }),
    );
    expect((await drawer(shop)).expected).toBe(after.expected);

    const stuck = await serverMoneyStuck(mongo.db, viewer(shop));
    expect(stuck).toMatchObject({ total: 0, rows: [] });
    // The return itself is not touched; its record comes with its settlements.
    const record = await getRecord(mongo.db, "returns", returnId, viewer(shop));
    expect(record?.record).toMatchObject({ total: 100_000, version: 1 });
    expect(record?.extra.settlements).toHaveLength(3);
    // Lists of returns do not mix settlements in.
    const page = await listResource(
      mongo.db,
      "returns",
      { kind: "all" } as never,
      viewer(shop),
    );
    expect(page.items.map((r) => r.id)).toEqual([returnId]);
    await clean(shop);
  });

  it("the same settlement pushed twice changes nothing the second time", async () => {
    const { shop, product, supplier, returnId } = await withReturn();
    const input = {
      ...settle(returnId, {
        credited: 10_000,
        replacement: replacement(shop, product, 50_000),
      }),
      supplierId: supplier,
      replacementPurchaseNo: "P-A-1",
    };
    for (let i = 0; i < 2; i++) {
      const [r] = await push(shop, op(shop, "purchaseReturn.settle", input));
      expect(r.status).toBe("applied");
    }
    expect(await balance(supplier)).toBe(140_000);
    expect(await stockOf(product)).toBe(200_000);
    await clean(shop);
  });

  it("replacement goods (row 54): free lines at the claim's value, nothing owed; cancelling puts all of it back", async () => {
    const { shop, product, supplier, returnId } = await withReturn();
    const s = settle(returnId, {
      credited: 20_000,
      cashBack: 10_000,
      replacement: replacement(shop, product, 70_000),
    });
    const cashBefore = (await drawer(shop)).expected;
    await ok(shop, "purchaseReturn.settle", s);
    const purchaseId = settlementIds.purchase(s.id);
    expect(await doc("purchases", purchaseId)).toMatchObject({
      total: 0,
      due: 0,
      replacementFor: returnId,
      items: [expect.objectContaining({ freeQty: 10_000, landed: 70_000 })],
    });
    const newBatch = batchId(shop, product, "NEW-1", FAR);
    expect(await doc("batches", newBatch)).toMatchObject({
      qty: 100_000,
      costTotal: 70_000,
      costQty: 100_000,
      expiry: FAR,
    });
    expect(await balance(supplier)).toBe(130_000);
    expect(await stockOf(product)).toBe(200_000);
    await clean(shop);

    // The goods go only with their settlement; a settlement is not a return to cancel.
    expect(
      await online(shop, "purchase.void", { purchaseId, reason: "x" }),
    ).toMatchObject({ ok: false, code: "REPLACEMENT_PURCHASE" });
    expect(
      await online(shop, "return.void", { id: s.id, reason: "x" }),
    ).toMatchObject({ ok: false, code: "NOT_FOUND" });
    // The return cannot be cancelled while it has a settlement.
    expect(
      await online(shop, "return.void", { id: returnId, reason: "x" }),
    ).toMatchObject({ ok: false, code: "HAS_SETTLEMENTS" });

    for (let i = 0; i < 2; i++)
      await ok(shop, "purchaseReturn.settleVoid", {
        settleId: s.id,
        reason: "keyed twice",
      });
    expect(await doc("returns", s.id)).toMatchObject({
      status: "voided",
      voidReason: "keyed twice",
    });
    expect(await doc("purchases", purchaseId)).toMatchObject({
      status: "voided",
    });
    expect(await doc("batches", newBatch)).toMatchObject({
      qty: 0,
      costTotal: 0,
    });
    expect(await balance(supplier)).toBe(150_000);
    expect(await stockOf(product)).toBe(100_000);
    expect((await drawer(shop)).expected).toBe(cashBefore);
    expect((await serverMoneyStuck(mongo.db, viewer(shop))).total).toBe(
      100_000,
    );
    await clean(shop);

    // And now the return itself can go.
    await ok(shop, "return.void", { id: returnId, reason: "not collected" });
    expect(await stockOf(product)).toBe(300_000);
    expect((await serverMoneyStuck(mongo.db, viewer(shop))).total).toBe(0);
    await clean(shop);
  });

  it("goods returned from the replacement purchase stop its settlement being cancelled, and nothing is half undone", async () => {
    const { shop, product, supplier, returnId } = await withReturn();
    const s = settle(returnId, {
      credited: 5_000,
      replacement: replacement(shop, product, 50_000),
    });
    await ok(shop, "purchaseReturn.settle", s);
    await ok(shop, "purchaseReturn.create", {
      id: randomUUID(),
      purchaseId: settlementIds.purchase(s.id),
      lines: [
        backLine(product, batchId(shop, product, "NEW-1", FAR), 1, "damaged"),
      ],
      settlement: "later",
      notes: "",
    });
    const due = await balance(supplier);
    expect(
      await online(shop, "purchaseReturn.settleVoid", {
        settleId: s.id,
        reason: "x",
      }),
    ).toMatchObject({ ok: false, code: "HAS_RETURNS" });
    expect(await balance(supplier)).toBe(due);
    expect((await doc("returns", s.id))?.status).toBe("active");
  });

  it("refuses: nothing in it, a return settled at once, a cancelled one, an unknown one, another shop's goods", async () => {
    const { shop, product, supplier, bought, returnId } = await withReturn();
    const other = await newShop();
    const foreign = await addMedicine(other);
    const atOnce = returnInput(supplier, [backLine(product, bought.batch, 1)], {
      settlement: "credit",
    });
    await ok(shop, "purchaseReturn.create", atOnce);
    expect(await balance(supplier)).toBe(145_000);
    const cases: Array<[Record<string, unknown>, string]> = [
      [settle(returnId, {}), "INVALID_INPUT"],
      [settle(atOnce.id, { cashBack: 1 }), "NOT_LATER"],
      [settle(randomUUID(), { cashBack: 1 }), "NOT_FOUND"],
      [
        settle(returnId, { replacement: replacement(shop, foreign, 100) }),
        "NOT_FOUND",
      ],
    ];
    for (const [input, code] of cases)
      expect(await online(shop, "purchaseReturn.settle", input)).toMatchObject({
        ok: false,
        code,
      });
    await ok(shop, "return.void", { id: returnId, reason: "x" });
    expect(
      await online(
        shop,
        "purchaseReturn.settle",
        settle(returnId, { cashBack: 1 }),
      ),
    ).toMatchObject({ ok: false, code: "RETURN_VOIDED" });
    // Another shop finds nothing to settle or cancel.
    expect(
      await online(
        other,
        "purchaseReturn.settle",
        settle(returnId, { cashBack: 1 }),
      ),
    ).toMatchObject({ ok: false, code: "NOT_FOUND" });
    await clean(shop);
  });
});

describe("the full stock count (row 63)", () => {
  const head = async (shop: Shop) =>
    Number((await doc("stores", shop.storeId))?.syncSeq);
  const countLine = (
    productId: string,
    batch: string | null,
    expected: number,
    counted: number,
    over: Record<string, unknown> = {},
  ) => ({
    productId,
    productName: "Seclo 20",
    batchId: batch,
    expected,
    counted,
    ...over,
  });
  const countOf = (asOfSyncSeq: number, lines: unknown[]) => ({
    id: randomUUID(),
    asOfSyncSeq,
    lines,
    scope: "shelf A",
    note: "",
  });
  const setup = async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const { batch } = await buy(shop, product, supplier, "S-1", NEAR);
    return { shop, product, supplier, batch };
  };
  const saleOf = (productId: string, batch: string, tabs: number) => ({
    id: randomUUID(),
    invoiceNo: `A-${randomUUID().slice(0, 6)}`,
    customerId: null,
    customerName: "",
    lines: [
      {
        productId,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "tab",
        qty: tabs * 1000,
        listPrice: 700,
        unitPrice: 700,
        unitCost: 500,
        discount: 0,
        batches: [{ batchId: batch, qty: tabs * 1000 }],
      },
    ],
    discount: 0,
    tendered: 1_000_000,
    paymentMethod: "cash",
    notes: "",
  });

  it("writes the difference, not the figure: a sale pushed during the count keeps its own effect", async () => {
    const { shop, product, batch } = await setup();
    const asOf = await head(shop);
    // Another counter sells 5 while the shelf is being counted.
    const sale = saleOf(product, batch, 5);
    expect(
      (
        await push(
          shop,
          op(shop, "sale.create", sale, { deviceId: randomUUID() }),
        )
      )[0].status,
    ).toBe("applied");
    // The records said 300 then; 290 were on the shelf.
    const count = countOf(asOf, [countLine(product, batch, 300_000, 290_000)]);
    const envelope = op(shop, "stock.count", count);
    expect((await push(shop, envelope))[0].status).toBe("applied");
    expect(await stockOf(product)).toBe(285_000);
    expect(await doc("batches", batch)).toMatchObject({
      qty: 285_000,
      // (Sales carry no cost: only the count's 10 tablets took theirs, at the average.)
      costTotal: 145_000,
    });
    expect(await doc("stockMovements", `${count.id}:m0`)).toMatchObject({
      type: "correction",
      reason: "count",
      qtyDelta: -10_000,
      costDelta: -5_000,
    });
    expect((await doc("stockCounts", count.id))?.flags).toEqual([
      "movedDuring",
    ]);
    // Sent again under another operation id: nothing more is written.
    expect((await push(shop, op(shop, "stock.count", count)))[0].status).toBe(
      "applied",
    );
    expect(await stockOf(product)).toBe(285_000);
    await clean(shop);
  });

  it("an unknown batch found on the shelf is made, a missing one goes to 0", async () => {
    const { shop, product, batch } = await setup();
    const found = batchId(shop, product, "FOUND", FAR);
    const count = countOf(await head(shop), [
      countLine(product, batch, 300_000, 0),
      countLine(product, found, 0, 40_000, {
        newBatch: { batchId: found, batchNo: "FOUND", expiry: FAR },
      }),
    ]);
    await ok(shop, "stock.count", count, "manager");
    expect(await doc("batches", batch)).toMatchObject({ qty: 0, costTotal: 0 });
    expect(await doc("batches", found)).toMatchObject({
      qty: 40_000,
      costTotal: 20_000,
      expiry: FAR,
    });
    expect(await stockOf(product)).toBe(40_000);
    await clean(shop);
  });

  it("a second count of the same batch within 24 hours is flagged, one that changes nothing too", async () => {
    const { shop, product, batch } = await setup();
    await ok(
      shop,
      "stock.count",
      countOf(await head(shop), [countLine(product, batch, 300_000, 300_000)]),
    );
    const second = countOf(await head(shop), [
      countLine(product, batch, 300_000, 299_000),
    ]);
    await ok(shop, "stock.count", second);
    expect(await doc("stockCounts", second.id)).toMatchObject({
      flags: ["recounted"],
      recounted: [batch],
    });
    const info = await countInfo(mongo.db, shop.storeId);
    expect(info.recentlyCounted).toEqual([
      expect.objectContaining({ productId: product, batchId: batch }),
    ]);
    expect(info.counts[0]).toMatchObject({ id: second.id, changed: 1 });
    expect(info.asOfSyncSeq).toBe(await head(shop));
  });

  it("figures that are not the shop's: online the person looks again, a phone's count is put right", async () => {
    const { shop, product, batch } = await setup();
    const wrong = countOf(await head(shop), [
      countLine(product, batch, 250_000, 250_000),
    ]);
    expect(await online(shop, "stock.count", wrong)).toMatchObject({
      ok: false,
      code: "COUNT_STALE_PULL",
    });
    // A cursor the shop has not reached says nothing about its records.
    expect(
      (
        await push(
          shop,
          op(shop, "stock.count", {
            ...wrong,
            asOfSyncSeq: 9_000_000,
          }),
        )
      )[0],
    ).toMatchObject({ status: "rejected", error: "COUNT_STALE_PULL" });
    expect(await stockOf(product)).toBe(300_000);
    const [pushed] = await push(shop, op(shop, "stock.count", wrong));
    expect(pushed.status).toBe("applied");
    expect(await stockOf(product)).toBe(250_000);
    expect((await doc("stockCounts", wrong.id))?.flags).toContain(
      "expectedMismatch",
    );
    await clean(shop);
  });

  it("refuses an unknown batch with no details, another product's batch, and a cashier", async () => {
    const { shop, product, batch } = await setup();
    const other = await addMedicine(shop, "Other");
    const seq = await head(shop);
    for (const line of [
      countLine(product, "nope", 0, 1000),
      countLine(other, batch, 0, 1000),
    ])
      expect(
        await online(shop, "stock.count", countOf(seq, [line])),
      ).toMatchObject({ ok: false, code: "INVALID_BATCH" });
    expect(
      await online(
        shop,
        "stock.count",
        countOf(seq, [countLine(product, batch, 300_000, 1)]),
        "cashier",
      ),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await stockOf(product)).toBe(300_000);
  });

  it("a product without batches is counted in its pool", async () => {
    const { shop } = await setup();
    const soap = randomUUID();
    await ok(shop, "product.create", {
      id: soap,
      name: "Soap",
      purchasePrice: 4000,
      sellingPrice: 5000,
      openingStock: 10_000,
      openingMovementId: randomUUID(),
      sku: "SOAP",
    });
    await ok(
      shop,
      "stock.count",
      countOf(await head(shop), [countLine(soap, null, 10_000, 12_000)]),
    );
    expect(await stockOf(soap)).toBe(12_000);
    await clean(shop);
  });

  it("lists the devices that have not pushed for 30 minutes, without the one asking or a revoked one", async () => {
    const { shop, product, batch } = await setup();
    const device = (code: string, over: Record<string, unknown> = {}) => ({
      _id: randomUUID() as never,
      storeId: shop.storeId,
      code,
      name: `Counter ${code}`,
      tokenHash: "x",
      createdBy: shop.owner,
      createdAt: new Date(),
      lastSeenAt: new Date(),
      revokedAt: null,
      ...over,
    });
    const fresh = device("A");
    const never = device("B");
    const asking = device("C");
    const old = device("E");
    await col("devices").insertMany([
      fresh,
      never,
      asking,
      device("D", { revokedAt: new Date() }),
      old,
    ]);
    for (const d of [fresh, old])
      await push(
        shop,
        op(shop, "sale.create", saleOf(product, batch, 1), {
          deviceId: String(d._id),
        }),
      );
    const hourAgo = new Date(Date.now() - 3_600_000);
    await col("appliedOps").updateMany(
      { storeId: shop.storeId, deviceId: old._id },
      { $set: { appliedAt: hourAgo } },
    );
    const { devices } = await countInfo(
      mongo.db,
      shop.storeId,
      String(asking._id),
    );
    expect(devices.map((d) => [d.code, d.lastPushAt])).toEqual([
      ["B", null],
      ["E", hourAgo.toISOString()],
    ]);
  });
});

describe("the counter: bought elsewhere, exchanges, clearance", () => {
  const elsewhere = (productId: string, batch: string | null) => ({
    id: randomUUID(),
    noInvoice: true,
    lines: [
      {
        itemIndex: 0,
        productId,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "strip",
        factor: 10,
        qty: 1000,
        qtyBase: 10_000,
        // More than it cost: the server prices it itself.
        unitPrice: 99_999,
        ...(batch ? { batches: [{ batchId: batch, qty: 10_000 }] } : {}),
        discardReason: "opened",
      },
    ],
    settlement: "cash",
    restock: false,
    notes: "no memo, brought by a regular",
  });

  it("a manager refunds at batch cost, nothing goes back on the shelf; a cashier may not (row 49)", async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const { batch } = await buy(shop, product, supplier, "S-1", FAR);
    const input = elsewhere(product, batch);
    expect(
      await online(shop, "saleReturn.create", input, "cashier"),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const [cashierPush] = await push(
      shop,
      op(
        shop,
        "saleReturn.create",
        { ...input, returnNo: "R-A-1", customerId: null },
        { actorUserId: shop.cashier },
      ),
    );
    expect(cashierPush.status).toBe("rejected");

    await ok(shop, "saleReturn.create", input, "manager");
    expect(await doc("returns", input.id)).toMatchObject({
      noInvoice: true,
      refId: "",
      total: 5_000,
      cashBack: 5_000,
      restock: false,
    });
    expect(await stockOf(product)).toBe(300_000);
    expect(await doc("stockMovements", `${input.id}:m0`)).toBeNull();
    // Cancelled: the money comes back, and nothing was ever on the shelf to take off.
    await ok(shop, "return.void", { id: input.id, reason: "typo" });
    expect(await stockOf(product)).toBe(300_000);
    expect((await drawer(shop)).expected).toBe(0);
    // Without a reason it is not even asked.
    expect(
      await online(shop, "saleReturn.create", {
        ...elsewhere(product, batch),
        notes: "",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    await clean(shop);
  });

  const sell = (
    productId: string,
    batch: string,
    line: Record<string, unknown> = {},
    over: Record<string, unknown> = {},
  ) => ({
    id: randomUUID(),
    invoiceNo: `A-${randomUUID().slice(0, 6)}`,
    customerId: null,
    customerName: "",
    lines: [
      {
        productId,
        productName: "Seclo 20",
        productNameBn: "",
        unit: "tab",
        qty: 10_000,
        listPrice: 700,
        unitPrice: 700,
        unitCost: 500,
        discount: 0,
        batches: [{ batchId: batch, qty: 10_000 }],
        ...line,
      },
    ],
    discount: 0,
    tendered: 1_000_000,
    paymentMethod: "cash",
    notes: "",
    ...over,
  });

  it("an exchange's sale keeps the link to its return; a made-up one is refused online, dropped from a phone", async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const { batch } = await buy(shop, product, supplier, "S-1", FAR);
    const ret = elsewhere(product, batch);
    const sale = sell(product, batch, {}, { exchangeOf: ret.id });
    await ok(shop, "saleReturn.create", { ...ret, exchangeSaleId: sale.id });
    await ok(shop, "sale.create", sale);
    expect(await doc("sales", sale.id)).toMatchObject({ exchangeOf: ret.id });

    const odd = sell(product, batch, {}, { exchangeOf: randomUUID() });
    expect(await online(shop, "sale.create", odd)).toMatchObject({
      ok: false,
      code: "NOT_FOUND",
    });
    const [pushed] = await push(shop, op(shop, "sale.create", odd));
    expect(pushed.status).toBe("applied");
    expect(await doc("sales", odd.id)).not.toHaveProperty("exchangeOf");
    await clean(shop);
  });

  it("a clearance is only for near-expiry stock, and a cashier's sale under it needs no approval (row 101)", async () => {
    const shop = await newShop();
    const product = await addMedicine(shop);
    const supplier = await addSupplier(shop);
    const near = await buy(shop, product, supplier, "N-1", NEAR);
    const far = await buy(shop, product, supplier, "F-1", FAR);
    const versionOf = async (id: string) =>
      Number((await doc("batches", id))?.version);
    const until = addDays(TODAY, 10);
    const clear = async (id: string, clearance: unknown) =>
      online(
        shop,
        "batch.update",
        { batchId: id, productId: product, changes: { clearance } },
        "manager",
        await versionOf(id),
      );
    expect(await clear(far.batch, { bp: 3000, until })).toMatchObject({
      ok: false,
      code: "CLEARANCE",
    });
    expect(
      await clear(near.batch, { bp: 3000, until: addDays(NEAR, 1) }),
    ).toMatchObject({ ok: false, code: "CLEARANCE" });
    expect(await clear(near.batch, { bp: 3000, until })).toMatchObject({
      ok: true,
    });
    expect((await doc("batches", near.batch))?.clearance).toEqual({
      bp: 3000,
      until,
    });

    const discount = 2_100; // 30% of ৳70
    const good = sell(product, near.batch, { discount, clearanceBp: 3000 });
    const madeUp = sell(product, far.batch, { discount, clearanceBp: 3000 });
    const rangUpAt = new Date().toISOString();
    for (const s of [good, madeUp])
      expect(
        (
          await push(
            shop,
            op(shop, "sale.create", s, { actorUserId: shop.cashier }),
          )
        )[0].status,
      ).toBe("applied");
    const flags = async (id: string) =>
      ((await doc("sales", id))?.flags as string[] | undefined) ?? [];
    const item = async (id: string) =>
      ((await doc("sales", id))?.items as Array<Record<string, unknown>>)?.[0];
    expect(await item(good.id)).toMatchObject({ clearanceBp: 3000 });
    expect(await flags(good.id)).toEqual([]);
    expect(await item(madeUp.id)).not.toHaveProperty("clearanceBp");

    // Ended by the manager after a phone rang a sale up under it: still policy when it arrives.
    await new Promise((r) => setTimeout(r, 5));
    expect(await clear(near.batch, null)).toMatchObject({ ok: true });
    const late = sell(product, near.batch, { discount, clearanceBp: 3000 });
    await push(shop, op(shop, "sale.create", late, { createdAt: rangUpAt }));
    expect(await item(late.id)).toMatchObject({ clearanceBp: 3000 });
    const after = sell(product, near.batch, { discount, clearanceBp: 3000 });
    await push(shop, op(shop, "sale.create", after));
    expect(await item(after.id)).not.toHaveProperty("clearanceBp");
    await clean(shop);
  });
});

describe("reports", () => {
  it("the builder, the register and the inspection list (row 104)", async () => {
    const { shop, product, bought, returnId } = await withReturn();
    const builder = await serverCompanyReturns(mongo.db, viewer(shop));
    expect(builder.groups).toEqual([
      expect.objectContaining({
        companyName: "Square",
        supplierName: "Square Depot",
        via: "batch",
        value: 50_000,
        lines: [
          expect.objectContaining({
            batchId: bought.batch,
            suggestedStrips: 10,
            reason: "expired",
          }),
        ],
      }),
    ]);
    const hidden = await serverCompanyReturns(mongo.db, {
      ...viewer(shop),
      canSeeCost: false,
    });
    expect(hidden.groups[0]).toMatchObject({ value: 0 });
    expect(hidden.groups[0].lines[0].value).toBe(0);

    const adjustId = randomUUID();
    await ok(shop, "stock.adjust", {
      id: adjustId,
      movementId: `${adjustId}:m0`,
      productId: product,
      type: "damage",
      qtyDelta: -10_000,
      note: "",
      batchId: bought.batch,
      reason: "damaged",
    });
    const version = Number((await doc("batches", bought.batch))?.version);
    await ok(
      shop,
      "batch.update",
      {
        batchId: bought.batch,
        productId: product,
        changes: { status: "quarantined" },
      },
      "owner",
      version,
    );
    const losses = await serverLosses(mongo.db, viewer(shop), {
      from: TODAY,
      to: TODAY,
    });
    expect(losses.rows.map((r) => [r.kind, r.value, r.batchNo])).toEqual([
      ["companyReturn", 100_000, "S-1"],
      ["writeOff", 5_000, "S-1"],
    ]);
    expect(losses.rows[0].refId).toBe(returnId);
    const inspection = await serverInspection(mongo.db, viewer(shop));
    expect(inspection.rows).toEqual([
      expect.objectContaining({
        batchId: bought.batch,
        qtyBase: 90_000,
        expired: true,
        quarantinedAt: expect.any(String),
      }),
    ]);
  });

  it("a grocery is answered from its store record alone, and counts nothing", async () => {
    const shop = await newShop();
    for (const answer of [
      (await serverCompanyReturns(mongo.db, viewer(shop))).groups,
      (await serverMoneyStuck(mongo.db, viewer(shop))).rows,
      (await serverLosses(mongo.db, viewer(shop), { from: TODAY, to: TODAY }))
        .rows,
      (await serverInspection(mongo.db, viewer(shop))).rows,
    ])
      expect(answer).toEqual([]);
  });

  it("no report shows another shop's returns, losses or counts", async () => {
    const { shop: a } = await withReturn();
    const { shop: b, product, bought } = await withReturn();
    await ok(b, "stock.count", {
      id: randomUUID(),
      asOfSyncSeq: Number((await doc("stores", b.storeId))?.syncSeq),
      lines: [
        {
          productId: product,
          productName: "",
          batchId: bought.batch,
          expected: 100_000,
          counted: 1_000,
        },
      ],
      scope: "",
      note: "",
    });
    expect((await serverMoneyStuck(mongo.db, viewer(a))).rows).toHaveLength(1);
    expect((await countInfo(mongo.db, a.storeId)).counts).toEqual([]);
    const text = JSON.stringify([
      await serverCompanyReturns(mongo.db, viewer(a)),
      await serverMoneyStuck(mongo.db, viewer(a)),
      await serverLosses(mongo.db, viewer(a), { from: TODAY, to: TODAY }),
      await serverInspection(mongo.db, viewer(a)),
    ]);
    expect(text).not.toContain(product);
    expect(text).not.toContain(bought.batch);
  });

  it("the shop's export holds its settlements and counts", async () => {
    const { shop, returnId } = await withReturn();
    const s = settle(returnId, { writeOff: 100_000 });
    await ok(shop, "purchaseReturn.settle", s);
    let out = "";
    await exportShop(mongo.db, shop.storeId, (line) => {
      out += line;
    });
    expect(out).toContain(s.id);
    expect(out).toContain("stockCounts");
  });
});

/** Quarantine twins are named after the batch they come from. */
it("a count makes a quarantine twin with its own identity", async () => {
  const shop = await newShop();
  const product = await addMedicine(shop);
  const supplier = await addSupplier(shop);
  const { batch } = await buy(shop, product, supplier, "S-1", EXPIRED);
  const twin = quarantineBatchId(shop.storeId, product, batch);
  await ok(shop, "stock.count", {
    id: randomUUID(),
    asOfSyncSeq: Number((await doc("stores", shop.storeId))?.syncSeq),
    lines: [
      {
        productId: product,
        productName: "",
        batchId: twin,
        expected: 0,
        counted: 20_000,
        newBatch: {
          batchId: twin,
          batchNo: "S-1",
          expiry: EXPIRED,
          quarantineOf: batch,
          status: "quarantined",
        },
      },
    ],
    scope: "",
    note: "",
  });
  expect(await doc("batches", twin)).toMatchObject({
    status: "quarantined",
    quarantineOf: batch,
    qty: 20_000,
  });
  await clean(shop);
});
