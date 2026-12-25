import type { Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { can, type Permission, type Role } from "@/auth/permissions";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { HttpError } from "../http";

/**
 * The Phase 5 report endpoints: who may read them, and that a shop only ever gets its own. (The
 * figures themselves are checked against the device in src/reports/__tests__/pharmacy-info-parity.)
 */

const holder = vi.hoisted(() => ({
  db: null as Db | null,
  storeId: "",
  role: "owner" as string,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/deps", () => ({
  getSyncDeps: async () => ({ db: holder.db }),
}));
vi.mock("@/db/server/mongo", () => ({ getDb: async () => holder.db }));
vi.mock("@/server/actor-request", () => ({
  requireActor: async (_request: Request, permission: Permission) => {
    if (!can(holder.role as Role, permission))
      throw new HttpError(403, "FORBIDDEN");
    return { storeId: holder.storeId, role: holder.role, userId: "u" };
  },
}));

let mongo: TestMongo;
let mine: string;
let other: string;

beforeAll(async () => {
  mongo = await startMongo();
  holder.db = mongo.db;
  mine = await mongo.seedStore("Mine");
  other = await mongo.seedStore("Other");
  const createdAt = new Date().toISOString();
  for (const [storeId, total] of [
    [mine, 1_000],
    [other, 77_000],
  ] as const) {
    await mongo.db.collection("sales").insertOne({
      _id: `${storeId}-s`,
      storeId,
      status: "active",
      deletedAt: null,
      createdAt,
      total,
    } as never);
    await mongo.db.collection("products").insertOne({
      _id: `${storeId}-p`,
      storeId,
      name: `Herbal of ${storeId}`,
      stock: 1,
      isActive: true,
      deletedAt: null,
    } as never);
    await mongo.db.collection("pharmacyProducts").insertOne({
      _id: `${storeId}-p:ph`,
      storeId,
      productId: `${storeId}-p`,
      catalogId: null,
      deletedAt: null,
      createdAt,
    } as never);
  }
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});
beforeEach(() => {
  holder.role = "owner";
  holder.storeId = mine;
});

const turnover = async () =>
  (await import("@/app/api/reports/turnover/route")).GET(
    new Request("http://localhost/api/reports/turnover"),
  );
const review = async () =>
  (await import("@/app/api/reports/catalog-review/route")).GET(
    new Request("http://localhost/api/reports/catalog-review"),
  );

it("each shop gets its own turnover and its own review list", async () => {
  for (const [storeId, total] of [
    [mine, 1_000],
    [other, 77_000],
  ] as const) {
    holder.storeId = storeId;
    const { months } = await (await turnover()).json();
    expect(months).toHaveLength(1);
    expect(months[0].turnover).toBe(total);
    const { rows } = await (await review()).json();
    expect(rows.map((r: { productId: string }) => r.productId)).toEqual([
      `${storeId}-p`,
    ]);
  }
});

it("a changed shop gets a new answer, not the remembered one", async () => {
  await turnover();
  await mongo.db.collection("sales").insertOne({
    _id: `${mine}-s2`,
    storeId: mine,
    status: "active",
    deletedAt: null,
    createdAt: new Date().toISOString(),
    total: 500,
  } as never);
  await mongo.db
    .collection("stores")
    .updateOne({ _id: mine as never }, { $inc: { syncSeq: 1 } });
  const { months } = await (await turnover()).json();
  expect(
    months.reduce((n: number, m: { turnover: number }) => n + m.turnover, 0),
  ).toBe(1_500);
});

it("a cashier reads neither", async () => {
  holder.role = "cashier";
  expect((await turnover()).status).toBe(403);
  expect((await review()).status).toBe(403);
});
