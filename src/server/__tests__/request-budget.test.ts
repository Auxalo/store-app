import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseListParams } from "@/data/spec";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { clearStoreCaches } from "../cache";
import { CATALOG_COL, invalidateCatalogCache } from "../catalog/store";
import {
  getRecord,
  listResource,
  lookupProduct,
  totalsOf,
  type Viewer,
} from "../data/service";
import {
  checkDevice,
  DEVICE_COOKIE,
  deviceCookieValue,
  registerDevice,
} from "../devices";
import { runOnlineCommand } from "../online-commands";

/**
 * How many database commands one online request may cost, on a server that has already warmed up.
 * Every command is a round trip to the database (about 200 ms when the server is far from it), so
 * this is a speed guard: a change that adds a read to every request, or puts index creation back
 * on the request path, fails here before it reaches a customer.
 */

let mongo: TestMongo;
let storeId: string;
let owner: string;
let viewer: Viewer;

const names: string[] = [];
const IGNORED = new Set([
  "hello",
  "isMaster",
  "ismaster",
  "saslStart",
  "saslContinue",
  "endSessions",
  "ping",
]);

async function commandsOf(work: () => Promise<unknown>): Promise<string[]> {
  names.length = 0;
  await work();
  return names.filter((n) => !IGNORED.has(n));
}

beforeAll(async () => {
  mongo = await startMongo();
  mongo.client.on("commandStarted", (event) => names.push(event.commandName));
  storeId = await mongo.seedStore();
  owner = await mongo.seedUser(storeId, "owner");
  viewer = { storeId, canSeeCost: true };
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const actor = () => ({
  id: owner,
  role: "owner" as const,
  storeId,
  deviceId: "budget-device",
});

const create = (over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  return {
    id,
    result: runOnlineCommand(mongo, actor(), {
      operationId: randomUUID(),
      type: "product.create",
      input: {
        id,
        name: "Milk",
        purchasePrice: 4000,
        sellingPrice: 5000,
        openingStock: 100_000,
        openingMovementId: randomUUID(),
        sku: `SKU-${id.slice(0, 6)}`,
        ...over,
      },
    }),
  };
};

const lineFor = (productId: string) => ({
  productId,
  productName: "Milk",
  productNameBn: "",
  unit: "pcs",
  qty: 1000,
  listPrice: 5000,
  unitPrice: 5000,
  unitCost: 0,
  discount: 0,
});

describe("database commands per online request (warm server)", () => {
  it("none of them creates an index", async () => {
    const seen = await commandsOf(async () => {
      await listResource(
        mongo.db,
        "products",
        parseListParams("products", {}),
        viewer,
      );
    });
    expect(seen).not.toContain("createIndexes");
  });

  it("a product list is one query", async () => {
    await listResource(
      mongo.db,
      "products",
      parseListParams("products", {}),
      viewer,
    );
    const seen = await commandsOf(() =>
      listResource(
        mongo.db,
        "products",
        parseListParams("products", {}),
        viewer,
      ),
    );
    expect(seen.length).toBeLessThanOrEqual(1);
  });

  it("a search by code is two queries at once, not one after the other", async () => {
    await listResource(
      mongo.db,
      "products",
      parseListParams("products", { q: "x" }),
      viewer,
    );
    const seen = await commandsOf(() =>
      listResource(
        mongo.db,
        "products",
        parseListParams("products", { q: "x1234" }),
        viewer,
      ),
    );
    expect(seen.length).toBeLessThanOrEqual(2);
  });

  it("totals are one aggregate", async () => {
    await totalsOf(
      mongo.db,
      "products",
      parseListParams("products", {}),
      viewer,
    );
    const seen = await commandsOf(() =>
      totalsOf(mongo.db, "products", parseListParams("products", {}), viewer),
    );
    expect(seen.length).toBeLessThanOrEqual(1);
  });

  it("one record with its related rows is two queries at once", async () => {
    const { id, result } = create();
    await result;
    const seen = await commandsOf(() =>
      getRecord(mongo.db, "products", id, viewer),
    );
    expect(seen.length).toBeLessThanOrEqual(2);
  });

  it("a code lookup is one query", async () => {
    const seen = await commandsOf(() =>
      lookupProduct(mongo.db, "nothing", viewer),
    );
    expect(seen.length).toBe(1);
  });

  it("a device that was just seen costs no database read to check again", async () => {
    clearStoreCaches();
    const deviceId = randomUUID();
    const registration = await registerDevice(mongo.db, {
      storeId,
      userId: owner,
      deviceId,
      name: "Test",
      existing: { ok: false, reason: "missing" },
    });
    const cookie = `${DEVICE_COOKIE}=${deviceCookieValue(deviceId, registration.token as string)}`;
    expect((await checkDevice(mongo.db, cookie)).ok).toBe(true);
    const seen = await commandsOf(() => checkDevice(mongo.db, cookie));
    expect(seen).toEqual([]);
  });

  it("a cash sale of two products stays within its budget", async () => {
    const a = create();
    const b = create();
    await Promise.all([a.result, b.result]);
    // Warm up once, then measure.
    const sell = () =>
      runOnlineCommand(mongo, actor(), {
        operationId: randomUUID(),
        type: "sale.create",
        input: {
          id: randomUUID(),
          lines: [lineFor(a.id), lineFor(b.id)],
          discount: 0,
          tendered: 10_000,
          paymentMethod: "cash",
          notes: "",
        },
      });
    await sell();
    const seen = await commandsOf(async () => {
      const result = await sell();
      expect(result.ok).toBe(true);
    });
    expect(seen).not.toContain("createIndexes");
    // 11 today: the "already done?" check, then the transaction (products, number counter, the
    // sale's id check, the shop's change counter, the sale, its stock movements, one bulk stock
    // update and its read-back, the "done" record) and its commit. It was about 15 and went up with
    // every line in the cart.
    expect(seen.length).toBeLessThanOrEqual(11);
  });

  /** A medicine kept in batches, with one batch of 330 tablets. */
  async function medicine() {
    const { id, result } = create({
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1500,
      packs: [{ unit: "strip", base: 10 }],
      mrp: 15_000,
      mrpPer: 10,
      trackBatch: true,
      openingStock: 0,
    });
    await result;
    return id;
  }
  const batchLine = (productId: string, batchNo: string) => ({
    productId,
    productName: "Seclo",
    productNameBn: "",
    unit: "strip",
    factor: 10,
    qty: 33_000,
    unitCost: 10_000,
    discount: 0,
    batchNo,
    expiry: "2028-01-31",
    mrp: 15_000,
    mrpPer: 10,
    batchId: batchIdFor(
      storeId,
      productId,
      batchIdentity({ batchNo, expiry: "2028-01-31" }),
    ),
  });
  const buy = (lines: unknown[]) =>
    runOnlineCommand(mongo, actor(), {
      operationId: randomUUID(),
      type: "purchase.create",
      input: {
        id: randomUUID(),
        date: "2026-10-02",
        lines,
        paid: 10_000_000,
        paymentMethod: "cash",
      },
    });

  it("a pharmacy sale costs at most three more than a grocery one (its batches: one read, one write; its pharmacy records: one read)", async () => {
    const a = await medicine();
    const b = await medicine();
    expect((await buy([batchLine(a, "A1"), batchLine(b, "B1")])).ok).toBe(true);
    const strip = (productId: string) => ({
      ...lineFor(productId),
      productName: "Seclo",
      unit: "strip",
      factor: 10,
      listPrice: 15_000,
      unitPrice: 15_000,
    });
    const sell = () =>
      runOnlineCommand(mongo, actor(), {
        operationId: randomUUID(),
        type: "sale.create",
        input: {
          id: randomUUID(),
          lines: [strip(a), strip(b)],
          discount: 0,
          tendered: 30_000,
          paymentMethod: "cash",
          notes: "",
        },
      });
    await sell();
    const seen = await commandsOf(async () => {
      const result = await sell();
      expect(result).toMatchObject({ ok: true });
    });
    // 14 since Phase 1C: the medicines' pharmacy records are read once (the line's register
    // snapshot `ph`, which an online device cannot write, and the ban/recall rule from the same
    // read). The catalog's class and generic are remembered between sales; a grocery sale reads
    // none of this.
    expect(seen.length).toBeLessThanOrEqual(14);
  });

  it("a purchase into batches costs at most two more than a grocery purchase", async () => {
    const milk = create();
    await milk.result;
    const groceryLine = {
      productId: milk.id,
      productName: "Milk",
      productNameBn: "",
      unit: "pcs",
      qty: 10_000,
      unitCost: 4000,
      discount: 0,
    };
    await buy([groceryLine]);
    const grocery = await commandsOf(async () => {
      expect((await buy([groceryLine])).ok).toBe(true);
    });
    const med = await medicine();
    await buy([batchLine(med, "W1")]);
    const pharmacy = await commandsOf(async () => {
      expect((await buy([batchLine(med, "W1")])).ok).toBe(true);
    });
    expect(pharmacy.length).toBeLessThanOrEqual(grocery.length + 2);
  });

  it("creating a product stays within its budget", async () => {
    await create().result;
    const seen = await commandsOf(async () => {
      const result = await create().result;
      expect(result.ok).toBe(true);
    });
    // The "already done?" check, the code-in-use check (a typed SKU or barcode), then the
    // transaction: the product, its opening stock movement, the shop's change counter, the "done"
    // record, and the commit.
    expect(seen.length).toBeLessThanOrEqual(8);
  });
  it("adding a medicine (product + pharmacy record) costs at most one more than a product", async () => {
    const add = () => {
      const id = randomUUID();
      return runOnlineCommand(mongo, actor(), {
        operationId: randomUUID(),
        type: "medicine.create",
        input: {
          product: {
            id,
            name: "Napa",
            unit: "tab",
            purchasePrice: 100,
            sellingPrice: 120,
            packs: [{ unit: "strip", base: 10 }],
            mrp: 1200,
            mrpPer: 10,
            sku: `MED-${id.slice(0, 6)}`,
          },
          pharmacy: { catalogId: null },
        },
      });
    };
    await add();
    const seen = await commandsOf(async () => {
      expect((await add()).ok).toBe(true);
    });
    expect(seen.length).toBeLessThanOrEqual(9);
  });

  it("while the catalog bans something, a pharmacy sale reads one more thing at most (the shop's links)", async () => {
    await mongo.db
      .collection<{ _id: string }>(CATALOG_COL.items)
      .insertOne({ _id: "banned-x", status: "banned" } as never);
    invalidateCatalogCache(mongo.db);
    const { id, result } = create({
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1500,
      packs: [{ unit: "strip", base: 10 }],
      mrp: 15_000,
      mrpPer: 10,
      trackBatch: true,
      openingStock: 0,
    });
    await result;
    const sell = () =>
      runOnlineCommand(mongo, actor(), {
        operationId: randomUUID(),
        type: "sale.create",
        input: {
          id: randomUUID(),
          lines: [
            {
              ...lineFor(id),
              unit: "strip",
              factor: 10,
              listPrice: 15_000,
              unitPrice: 15_000,
            },
          ],
          discount: 0,
          tendered: 30_000,
          paymentMethod: "cash",
          notes: "",
        },
      });
    await sell();
    const seen = await commandsOf(async () => {
      expect((await sell()).ok).toBe(true);
    });
    expect(seen.length).toBeLessThanOrEqual(14);
    await mongo.db
      .collection<{ _id: string }>(CATALOG_COL.items)
      .deleteOne({ _id: "banned-x" });
    invalidateCatalogCache(mongo.db);
  });

  it("grocery sales, returns and purchases never read what Phase 4 added", async () => {
    const milk = create();
    await milk.result;
    const collections: string[] = [];
    const listen = (event: { command: Record<string, unknown> }) => {
      const c = event.command;
      const named = c.find ?? c.aggregate ?? c.insert ?? c.update;
      if (typeof named === "string") collections.push(named);
    };
    mongo.client.on("commandStarted", listen as never);
    const id = randomUUID();
    const save = (type: string, input: unknown) =>
      runOnlineCommand(mongo, actor(), {
        operationId: randomUUID(),
        type,
        input,
      });
    try {
      expect(
        await save("sale.create", {
          id,
          lines: [lineFor(milk.id)],
          discount: 0,
          tendered: 10_000,
          paymentMethod: "cash",
          notes: "",
        }),
      ).toMatchObject({ ok: true });
      // A sale does not look for the return of an exchange it does not name, nor for a count.
      expect(collections).not.toContain("returns");
      expect(collections).not.toContain("stockCounts");
      expect(collections).not.toContain("batches");

      // A purchase, and goods back from the sale and from the purchase.
      collections.length = 0;
      const purchaseId = randomUUID();
      expect(
        await save("purchase.create", {
          id: purchaseId,
          supplierId: null,
          date: "2026-01-05",
          lines: [
            {
              productId: milk.id,
              productName: "Milk",
              unit: "pcs",
              qty: 2000,
              unitCost: 4000,
            },
          ],
          paid: 8000,
        }),
      ).toMatchObject({ ok: true });
      const back = {
        itemIndex: 0,
        productId: milk.id,
        productName: "Milk",
        unit: "pcs",
        qty: 1000,
      };
      expect(
        await save("saleReturn.create", {
          id: randomUUID(),
          saleId: id,
          lines: [{ ...back, unitPrice: 5000 }],
        }),
      ).toMatchObject({ ok: true });
      const returnId = randomUUID();
      expect(
        await save("purchaseReturn.create", {
          id: returnId,
          purchaseId,
          settlement: "cash",
          lines: [{ ...back, unitCost: 4000 }],
        }),
      ).toMatchObject({ ok: true });
      expect(await save("return.void", { id: returnId })).toMatchObject({
        ok: true,
      });
      expect(collections).toContain("returns");
      expect(collections).not.toContain("stockCounts");
      expect(collections).not.toContain("batches");
      expect(collections).not.toContain("pharmacyProducts");
    } finally {
      mongo.client.off("commandStarted", listen as never);
    }
  });

  it("in a pharmacy, a purchase into batches reads the short list once more (and writes only when it closes rows)", async () => {
    const milk = create();
    await milk.result;
    const groceryLine = {
      productId: milk.id,
      productName: "Milk",
      productNameBn: "",
      unit: "pcs",
      qty: 10_000,
      unitCost: 4000,
      discount: 0,
    };
    await buy([groceryLine]);
    const grocery = await commandsOf(async () => {
      expect((await buy([groceryLine])).ok).toBe(true);
    });
    // The shop has pharmacy data (the sticky flag, as its first medicine or short-list row sets it).
    await mongo.db
      .collection<{ _id: string }>("stores")
      .updateOne({ _id: storeId }, { $set: { hasPharmacyData: true } });
    const med = await medicine();
    await buy([batchLine(med, "S1")]);
    const pharmacy = await commandsOf(async () => {
      expect((await buy([batchLine(med, "S1")])).ok).toBe(true);
    });
    // Its batches (one read, one write) and the short list's rows still wanted (one read).
    expect(pharmacy.length).toBeLessThanOrEqual(grocery.length + 3);
    // With a row to close: one counter write and one bulk write more.
    expect(
      (
        await runOnlineCommand(mongo, actor(), {
          operationId: randomUUID(),
          type: "shortList.add",
          input: { id: randomUUID(), productId: med, name: "Seclo" },
        })
      ).ok,
    ).toBe(true);
    const closing = await commandsOf(async () => {
      expect((await buy([batchLine(med, "S1")])).ok).toBe(true);
    });
    expect(closing.length).toBeLessThanOrEqual(pharmacy.length + 2);
  });
});
