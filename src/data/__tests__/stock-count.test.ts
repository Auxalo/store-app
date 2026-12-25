import "fake-indexeddb/auto";
import { QueryClient } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "@/commands/local/run";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { applyResultToCache } from "../cache-sync";
import { DataError } from "../errors";
import { localCountSheet, onlineCountSheet } from "../stock-count";

vi.mock("server-only", () => ({}));

/** The browser's requests, answered by the real server queries. */
const server = vi.hoisted(() => ({
  page: null as null | ((...args: never[]) => Promise<unknown>),
  record: null as null | ((...args: never[]) => Promise<unknown>),
  head: null as null | (() => Promise<number>),
}));
vi.mock("../online", async (original) => ({
  ...(await original<typeof import("../online")>()),
  fetchPage: (...args: never[]) => server.page?.(...args),
  fetchRecord: (...args: never[]) => server.record?.(...args),
  fetchHead: () => server.head?.(),
}));

/** The count sheet (plan §9.5, row 63): the same from the device as from the server. */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;
beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Count pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});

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
      trackBatch: true,
      sku: name.toUpperCase(),
    },
    pharmacy: { catalogId: null, ...pharmacy },
  });
  return id;
}

describe("the count sheet", () => {
  it("is the same online as on the device, for all, a shelf and a company", async () => {
    const { getRecord, listResource } = await import("@/server/data/service");
    const pages: string[] = [];
    let bump = 0;
    server.page = (async (
      resource: "batches",
      params: never,
      cursor: string | null,
      limit: number,
    ) => {
      pages.push(resource);
      return listResource(
        mongo.db,
        resource,
        params,
        { storeId, canSeeCost: true, timeZone: "Asia/Dhaka" },
        { cursor, limit },
      );
    }) as never;
    server.head = async () => {
      const store = await mongo.db
        .collection<{ _id: string; syncSeq: number }>("stores")
        .findOne({ _id: storeId });
      return (store?.syncSeq ?? 0) + bump;
    };

    const d = await createDevice(mongo, storeId, "owner", ownerId);
    const a = await medicine(d, "Alpha", { company: "Square", shelf: "A-1" });
    const b = await medicine(d, "Beta", { company: "Beximco", shelf: "B-1" });
    const line = (productId: string, batchNo: string, expiry: string) => ({
      productId,
      productName: "x",
      unit: "tab",
      qty: 100_000,
      unitCost: 1_000,
      batchNo,
      expiry,
    });
    const year = new Date().getFullYear();
    await run(d, "purchase.create", {
      id: newId(),
      supplierId: null,
      date: new Date().toISOString().slice(0, 10),
      lines: [
        line(a, "LATE", `${year + 3}-01-31`),
        line(a, "SOON", `${year + 2}-01-31`),
        line(b, "B1", `${year + 2}-01-31`),
      ],
      paid: 100_000_000,
    });
    // A quarantined batch is on the shelf too, and is counted.
    const soon = batchIdFor(
      storeId,
      a,
      batchIdentity({ batchNo: "SOON", expiry: `${year + 2}-01-31` }),
    );
    await run(d, "batch.update", {
      productId: a,
      batchId: soon,
      changes: { status: "quarantined" },
    });
    await d.sync();
    await run(d, "stock.count", {
      id: newId(),
      asOfSyncSeq: (await localCountSheet(d.db, { kind: "all" })).asOfSyncSeq,
      lines: [
        { productId: a, batchId: soon, expected: 100_000, counted: 99_000 },
      ],
    });
    await d.sync();
    expect(
      (await d.db.outbox.toArray()).filter((o) => o.status !== "synced"),
    ).toEqual([]);

    const all = await localCountSheet(d.db, { kind: "all" });
    expect(await onlineCountSheet({ kind: "all" })).toEqual(all);
    expect(
      all.products.map((p) => [
        p.name,
        p.shelf,
        p.lines.map((l) => [l.batchNo, l.status, l.expected, l.recounted]),
      ]),
    ).toEqual([
      [
        "Alpha",
        "A-1",
        [
          ["SOON", "quarantined", 99_000, true],
          ["LATE", "active", 100_000, false],
        ],
      ],
      ["Beta", "B-1", [["B1", "active", 100_000, false]]],
    ]);
    for (const [filter, names] of [
      [{ kind: "shelf", shelf: "a-1" }, ["Alpha"]],
      [{ kind: "company", company: "beximco" }, ["Beta"]],
      [{ kind: "company", companyId: "none-such" }, []],
    ] as const) {
      const mine = await localCountSheet(d.db, filter);
      expect(mine.products.map((p) => p.name)).toEqual(names);
      expect(await onlineCountSheet(filter)).toEqual(mine);
    }

    // One medicine again while it is being counted: only its own records are asked for.
    server.record = (async (resource: "products", id: string) => {
      const found = await getRecord(mongo.db, resource, id, {
        storeId,
        canSeeCost: true,
        timeZone: "Asia/Dhaka",
      });
      if (!found) throw new DataError("NOT_FOUND", 404);
      return found;
    }) as never;
    pages.length = 0;
    const scope = { kind: "products" as const, ids: [a] };
    const one = await localCountSheet(d.db, scope);
    expect(one.products).toEqual([all.products[0]]);
    expect(await onlineCountSheet(scope)).toEqual(one);
    expect(pages).toEqual(["batches"]);
    expect(
      (await onlineCountSheet({ kind: "products", ids: ["none"] })).products,
    ).toEqual([]);

    // Somebody saved while the lists were read: they are read again.
    pages.length = 0;
    const page = server.page as unknown as (...a: never[]) => Promise<unknown>;
    server.page = (async (...args: never[]) => {
      if (pages.length === 0) bump = 1;
      return page(...args);
    }) as never;
    const sheet = await onlineCountSheet({ kind: "all" });
    expect(pages.filter((r) => r === "batches")).toHaveLength(2);
    expect(sheet.asOfSyncSeq).toBe(all.asOfSyncSeq + 1);
  }, 60_000);
});

describe("what a save makes out of date", () => {
  it("a settlement refreshes its return's page, the builder and the losses", () => {
    const client = new QueryClient();
    const keys = [
      ["data", "record", "returns", "r1"],
      ["data", "company-returns", "money-stuck"],
      ["data", "losses", "2027-08-01", "2027-08-31"],
      ["data", "list", "expenses", "{}", "50"],
    ];
    for (const key of keys) client.setQueryData(key, "x");
    client.setQueryData(keys[0], {
      record: { id: "r1", settlement: "later" },
      extra: {},
    });
    applyResultToCache(client, [
      { collection: "returns", doc: { id: "s1", kind: "settlement" } },
    ] as never);
    expect(
      keys.map((k) => client.getQueryState(k)?.isInvalidated ?? "gone"),
    ).toEqual([true, true, true, false]);
  });
});
