import type { Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";

/**
 * A shop created as a pharmacy (operator panel, `pnpm shop:create --type pharmacy`): the store says
 * so, and its first device gets the `store.businessType` setting with everything else. Better Auth
 * is replaced by a stand-in that only records the user.
 */

const holder = vi.hoisted(() => ({ db: null as Db | null, users: 0 }));

vi.mock("server-only", () => ({}));
vi.mock("@/db/server/mongo", () => ({
  getDb: async () => holder.db,
}));
vi.mock("@/auth/server", () => ({
  getAuth: async () => ({
    $context: Promise.resolve({
      adapter: { findOne: async () => null },
      internalAdapter: {
        createUser: async (user: Record<string, unknown>) => ({
          id: `user-${++holder.users}`,
          ...user,
        }),
        linkAccount: async () => ({}),
      },
      password: { hash: async (password: string) => `hashed:${password}` },
    }),
  }),
}));

let mongo: TestMongo;

beforeAll(async () => {
  mongo = await startMongo();
  holder.db = mongo.db;
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const owner = (username: string) => ({
  storeName: "Shop",
  ownerName: "Owner",
  username,
  password: "secret-password",
});

describe("createStoreWithOwner", () => {
  it("makes a pharmacy when asked: on the store, and as a synced setting", async () => {
    const { createStoreWithOwner } = await import("../onboarding");
    const { listShops } = await import("../admin-shops");
    const { storeId } = await createStoreWithOwner({
      ...owner("pharma1"),
      businessType: "pharmacy",
    });
    const store = await mongo.db
      .collection("stores")
      .findOne({ _id: storeId as never });
    expect(store).toMatchObject({ businessType: "pharmacy", syncSeq: 1 });
    expect(
      await mongo.db
        .collection("settings")
        .findOne({ _id: `${storeId}:store.businessType` as never }),
    ).toMatchObject({
      storeId,
      key: "store.businessType",
      value: "pharmacy",
      syncSeq: 1,
      deletedAt: null,
    });
    const [row] = await listShops(mongo.db, { ids: [storeId] });
    expect(row.businessType).toBe("pharmacy");
  });

  it("makes a retail shop exactly as before otherwise", async () => {
    const { createStoreWithOwner } = await import("../onboarding");
    const { listShops } = await import("../admin-shops");
    const { storeId } = await createStoreWithOwner(owner("grocer1"));
    const store = await mongo.db
      .collection("stores")
      .findOne({ _id: storeId as never });
    expect(store?.businessType).toBeUndefined();
    expect(store?.syncSeq).toBe(0);
    expect(
      await mongo.db.collection("settings").countDocuments({ storeId }),
    ).toBe(0);
    const [row] = await listShops(mongo.db, { ids: [storeId] });
    expect(row.businessType).toBe("retail");
  });
});
