import type { Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";

/**
 * A shop created as a pharmacy (operator panel, `pnpm shop:create --type pharmacy`): the store says
 * so, and its first device gets the `store.businessType` setting with everything else. Better Auth
 * is replaced by a stand-in that only records the user.
 */

const holder = vi.hoisted(() => ({
  db: null as Db | null,
  users: 0,
  env: {} as Record<string, string>,
  mails: [] as Array<{ to: string; text: string }>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db/server/mongo", () => ({
  getDb: async () => holder.db,
}));
vi.mock("@/config/signup", () => ({ SIGNUP_OPEN: true }));
vi.mock("@/lib/env", () => ({ serverEnv: () => holder.env }));
vi.mock("../mail", () => ({
  SYNTHETIC_EMAIL_SUFFIX: "@users.store-app.invalid",
  sendMail: async (mail: { to: string; text: string }) => {
    holder.mails.push(mail);
    return true;
  },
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

describe("POST /api/stores", () => {
  async function signUp(
    username: string,
    host: string,
    extra: Record<string, unknown> = {},
  ) {
    const { POST } = await import("@/app/api/stores/route");
    const { resetRateLimits } = await import("../rate-limit");
    resetRateLimits();
    const res = await POST(
      new Request("http://localhost/api/stores", {
        method: "POST",
        headers: { host, "content-type": "application/json" },
        body: JSON.stringify({
          ...owner(username),
          email: `${username}@example.test`,
          ...extra,
        }),
      }),
    );
    expect(res.status).toBe(201);
    const { storeId } = (await res.json()) as { storeId: string };
    const store = await mongo.db
      .collection("stores")
      .findOne({ _id: storeId as never });
    return store?.businessType ?? "retail";
  }

  it("makes the kind of shop chosen on the form, else the one the address suggests", async () => {
    expect(await signUp("signer1", "pharmacy.hishab.trade")).toBe("pharmacy");
    expect(await signUp("signer2", "hishab.trade")).toBe("retail");
    expect(
      await signUp("signer3", "pharmacy.hishab.trade", {
        businessType: "retail",
      }),
    ).toBe("retail");
    expect(
      await signUp("signer4", "hishab.trade", { businessType: "pharmacy" }),
    ).toBe("pharmacy");
  });

  it("a pharmacy's welcome mail opens the pharmacy address, when there is one", async () => {
    const mailOf = async (username: string, businessType: string) => {
      holder.mails.length = 0;
      await signUp(username, "hishab.trade", { businessType });
      return holder.mails[0].text;
    };
    holder.env = {
      BETTER_AUTH_URL: "https://hishab.trade",
      PHARMACY_APP_URL: "https://pharmacy.hishab.trade/",
    };
    expect(await mailOf("mailer1", "pharmacy")).toContain(
      "https://pharmacy.hishab.trade/login",
    );
    const retail = await mailOf("mailer2", "retail");
    expect(retail).toContain("https://hishab.trade/login");
    expect(retail).not.toContain("pharmacy.hishab.trade");
    holder.env = { BETTER_AUTH_URL: "https://hishab.trade" };
    expect(await mailOf("mailer3", "pharmacy")).toContain(
      "https://hishab.trade/login",
    );
    holder.env = {};
  });
});
