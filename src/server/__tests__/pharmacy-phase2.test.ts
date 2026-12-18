import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { OP_SCHEMA_VERSION } from "@/commands/definitions";
import { parseListParams } from "@/data/spec";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { rxKeyOf, rxRecordId } from "@/lib/rx";
import type { OpEnvelope, PushResult, WireChange } from "@/schemas/sync";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { clearStoreCaches } from "../cache";
import { CATALOG_COL } from "../catalog/store";
import { serverCatalogUpdates } from "../catalog-updates";
import { getRecord, hideCostInChanges, listResource } from "../data/service";
import { runOnlineCommand } from "../online-commands";
import { pharmacyReminders } from "../pharmacy-reminders";
import { serverProfit, serverRegister } from "../pharmacy-reports";
import { rxKeyUsed } from "../rx-reuse";
import { handlePull } from "../sync/pull";
import { handlePush } from "../sync/push";

vi.mock("server-only", () => ({}));

/**
 * Pharmacy mode, Phase 2, on the server: the policy mirrored on the store, prescriptions written
 * with sales (and their privacy), the narcotic gate and one purchase per Rx, the cashier's discount
 * cap, a customer's own discount, the registers and profit report, catalog update badges and the
 * licence reminders. A phone's sale is never refused for these: it is flagged. Online is refused.
 */

let mongo: TestMongo;
const commands: Array<{ name: string; collection: string }> = [];

beforeAll(async () => {
  mongo = await startMongo();
  mongo.client.on("commandStarted", (event) => {
    const c = event.command as Record<string, unknown>;
    const name = event.commandName;
    commands.push({ name, collection: String(c[name] ?? "") });
  });
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const col = (name: string) => mongo.db.collection(name);

let clock = Date.parse("2026-10-02T10:00:00.000Z");
const tick = () => {
  clock += 1000;
  return new Date(clock).toISOString();
};

interface Shop {
  storeId: string;
  owner: string;
  manager: string;
  cashier: string;
  device: string;
}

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

const set = (shop: Shop, key: string, value: unknown) =>
  op(shop, "setting.set", { key, value, baseVersion: 0 });

async function push(shop: Shop, ...ops: OpEnvelope[]): Promise<PushResult[]> {
  const res = await handlePush(
    mongo,
    { storeId: shop.storeId, deviceId: shop.device },
    { deviceId: shop.device, appVersion: "9.9.9", ops },
  );
  return res.results;
}

async function newShop(pharmacy: boolean): Promise<Shop> {
  const storeId = await mongo.seedStore(pharmacy ? "Pharmacy" : "Grocery");
  const shop = {
    storeId,
    owner: await mongo.seedUser(storeId, "owner"),
    manager: await mongo.seedUser(storeId, "manager"),
    cashier: await mongo.seedUser(storeId, "cashier"),
    device: randomUUID(),
  };
  if (pharmacy) {
    const [result] = await push(
      shop,
      set(shop, "store.businessType", "pharmacy"),
    );
    expect(result.status).toBe("applied");
  }
  return shop;
}

const who = (shop: Shop, role: Role) => ({
  id:
    role === "owner"
      ? shop.owner
      : role === "manager"
        ? shop.manager
        : shop.cashier,
  role,
  storeId: shop.storeId,
  deviceId: "online-device",
});

const online = (
  shop: Shop,
  role: Role,
  type: string,
  input: unknown,
  baseVersion?: number,
) =>
  runOnlineCommand(mongo, who(shop, role), {
    operationId: randomUUID(),
    type,
    input,
    baseVersion,
  });

async function addProduct(shop: Shop, price = 10_000): Promise<string> {
  const id = randomUUID();
  const [result] = await push(
    shop,
    op(shop, "product.create", {
      id,
      name: "Pethidine",
      unit: "pcs",
      purchasePrice: price / 2,
      sellingPrice: price,
      openingStock: 1_000_000,
      openingMovementId: randomUUID(),
    }),
  );
  expect(result.status).toBe("applied");
  return id;
}

/** A medicine of this class (the shop's own record), with 50 strips in a batch. */
async function addMedicine(shop: Shop, rxClass: string): Promise<string> {
  const id = randomUUID();
  const made = await online(shop, "owner", "medicine.create", {
    product: {
      id,
      name: `Med ${rxClass}`,
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1500,
      packs: [{ unit: "strip", base: 10 }],
      mrp: 15_000,
      mrpPer: 10,
      sku: `M-${id.slice(0, 8)}`,
    },
    pharmacy: { catalogId: null, generic: rxClass, rxClass },
  });
  expect(made).toMatchObject({ ok: true });
  const bought = await online(shop, "owner", "purchase.create", {
    id: randomUUID(),
    supplierId: null,
    supplierName: "Depot",
    invoiceRef: `INV-${id.slice(0, 6)}`,
    date: "2026-10-02",
    lines: [
      {
        productId: id,
        productName: `Med ${rxClass}`,
        productNameBn: "",
        unit: "strip",
        factor: 10,
        qty: 50_000,
        freeQty: 0,
        unitCost: 10_000,
        discount: 0,
        batchNo: `B-${rxClass}`,
        expiry: "2029-01-31",
        mrp: 15_000,
        mrpPer: 10,
        batchId: batchIdFor(
          shop.storeId,
          id,
          batchIdentity({ batchNo: `B-${rxClass}`, expiry: "2029-01-31" }),
        ),
      },
    ],
    discount: 0,
    paid: 500_000,
    paymentMethod: "cash",
  });
  expect(bought).toMatchObject({ ok: true });
  return id;
}

/** A strip of a medicine as the online counter sends it (`ph`: what the browser claims, if any). */
const strip = (productId: string, ph?: { rx: string; gen: string }) => ({
  productId,
  productName: "Med",
  productNameBn: "",
  unit: "strip",
  factor: 10,
  qty: 1000,
  listPrice: 15_000,
  unitPrice: 15_000,
  unitCost: 0,
  discount: 0,
  ...(ph ? { ph } : {}),
});

const line = (
  productId: string,
  rx: string | null,
  over: Record<string, unknown> = {},
) => ({
  productId,
  productName: "Pethidine",
  productNameBn: "",
  unit: "pcs",
  qty: 1000,
  listPrice: 10_000,
  unitPrice: 10_000,
  unitCost: 0,
  discount: 0,
  ...(rx ? { ph: { rx, gen: "pethidine" } } : {}),
  ...over,
});

let invoice = 0;
const saleOf = (lines: unknown[], over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  return {
    id,
    payload: {
      id,
      invoiceNo: `RX-${String(++invoice).padStart(4, "0")}`,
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
};

const RX = {
  patient: { name: "Rahim Uddin", age: 54, phone: "01711000000" },
  doctor: { name: "Dr. Karim", regNo: "A-12345" },
  rxDate: "2026-10-01",
  rxRef: "77",
};

const store = (shop: Shop) =>
  col("stores").findOne({ _id: shop.storeId as never });
const saleDoc = (id: string) => col("sales").findOne({ _id: id as never });
/** The register snapshot of a stored sale's first line. */
const firstPh = async (id: string) =>
  (
    (await saleDoc(id))?.items as Array<{ ph?: { rx: string } }> | undefined
  )?.[0]?.ph;
const rxDoc = (saleId: string) =>
  col("rxRecords").findOne({ _id: rxRecordId(saleId) as never });

describe("the policy and licences mirrored on the store", () => {
  it("setting.set writes the gate the sale path reads", async () => {
    const shop = await newShop(true);
    await push(
      shop,
      set(shop, "pharmacy.policy", {
        cashierMaxDiscountBp: 500,
        defaultDiscountBp: 200,
        rx: { antibiotic: "ask" },
      }),
    );
    expect((await store(shop))?.pharmacyGate).toEqual({
      cashierMaxDiscountBp: 500,
      defaultDiscountBp: 200,
      dncLicence: false,
      rx: { antibiotic: "ask", psychotropic: "record", narcotic: "require" },
    });
    await push(
      shop,
      set(shop, "pharmacy.profile", {
        drugLicenceNo: "DL-1",
        dncLicenceNo: "DNC-9",
        pharmacists: [],
      }),
    );
    expect((await store(shop))?.pharmacyGate).toMatchObject({
      cashierMaxDiscountBp: 500,
      dncLicence: true,
    });
  });

  it("a pharmacy whose settings came before the mirror gets it on its first sale", async () => {
    const shop = await newShop(true);
    await col("settings").insertOne({
      _id: `${shop.storeId}:pharmacy.profile` as never,
      storeId: shop.storeId,
      key: "pharmacy.profile",
      value: { dncLicenceNo: "DNC-1", pharmacists: [] },
      deletedAt: null,
    });
    expect((await store(shop))?.pharmacyGate).toBeUndefined();
    const product = await addProduct(shop);
    const s = saleOf([line(product, "narcotic")], { rx: RX });
    const [result] = await push(shop, op(shop, "sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect((await store(shop))?.pharmacyGate).toMatchObject({
      dncLicence: true,
    });
    expect((await saleDoc(s.id))?.flags).toBeUndefined();
  });

  it("a grocery's sale reads and writes nothing of the kind", async () => {
    const shop = await newShop(false);
    const product = await addProduct(shop);
    const s = saleOf([line(product, null)]);
    commands.length = 0;
    const [result] = await push(shop, op(shop, "sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect(
      commands.some(
        (c) => c.collection === "rxRecords" || c.collection === "settings",
      ),
    ).toBe(false);
    const stored = await store(shop);
    expect(stored?.pharmacyGate).toBeUndefined();
    expect(stored?.hasPharmacyData).toBeUndefined();
    expect(await saleDoc(s.id)).not.toHaveProperty("flags");
  });
});

describe("prescriptions written with the sale", () => {
  let shop: Shop;
  let product: string;
  beforeAll(async () => {
    shop = await newShop(true);
    product = await addProduct(shop);
  });

  it("writes the sale's :rx record with the sale and flags the shop; no serial is stored", async () => {
    const s = saleOf([line(product, "antibiotic")], { rx: RX });
    const [result] = await push(shop, op(shop, "sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect(result.docs?.some((d) => d.collection === "rxRecords")).toBe(true);
    const rec = await rxDoc(s.id);
    expect(rec).toMatchObject({
      storeId: shop.storeId,
      saleId: s.id,
      kinds: ["antibiotic"],
      patient: { name: "Rahim Uddin", age: 54 },
      doctor: { name: "Dr. Karim", regNo: "A-12345" },
      lines: [{ itemIndex: 0, productId: product, qtyBase: 1000 }],
    });
    // An antibiotic's record keeps no reuse key (only a narcotic's or psychotropic's does).
    expect(rec).not.toHaveProperty("rxKey");
    expect(rec).not.toHaveProperty("serial");
    expect((await store(shop))?.hasPharmacyData).toBe(true);
    expect((await saleDoc(s.id))?.hasRx).toBe(true);
  });

  it("a sale without an rx block writes no record", async () => {
    const s = saleOf([line(product, "antibiotic")]);
    await push(shop, op(shop, "sale.create", s.payload));
    expect(await rxDoc(s.id)).toBeNull();
  });

  it("cancelling the sale marks its prescription voided (it stays for the registers)", async () => {
    const s = saleOf([line(product, "psychotropic")], { rx: RX });
    await push(shop, op(shop, "sale.create", s.payload));
    expect((await rxDoc(s.id))?.rxKey).toMatch(/^rk_/);
    const voided = await online(shop, "owner", "sale.void", {
      saleId: s.id,
      reason: "test",
    });
    expect(voided).toMatchObject({ ok: true });
    expect(await rxDoc(s.id)).toMatchObject({ voided: true, version: 2 });
  });
});

describe("narcotics: the DNC licence and one purchase per prescription", () => {
  let shop: Shop;
  let product: string;
  let narcotic: string;
  let antibiotic: string;
  beforeAll(async () => {
    shop = await newShop(true);
    product = await addProduct(shop);
    narcotic = await addMedicine(shop, "narcotic");
    antibiotic = await addMedicine(shop, "antibiotic");
  }, 60_000);

  it("online, the class is the shop's own, never the browser's", async () => {
    // A browser that says the narcotic is over the counter, with no prescription: still refused
    // for the licence, and the stored line would carry the shop's class.
    const looser = await online(shop, "cashier", "sale.create", {
      id: randomUUID(),
      lines: [strip(narcotic, { rx: "otc", gen: "" })],
      tendered: 15_000,
    });
    expect(looser).toMatchObject({ ok: false, code: "NARCOTIC_LICENCE" });
    // And a plain product cannot be made stricter (or anything) by the browser either.
    const id = randomUUID();
    const plain = await online(shop, "owner", "sale.create", {
      id,
      lines: [line(product, "narcotic")],
      tendered: 10_000,
    });
    expect(plain).toMatchObject({ ok: true });
    expect(await firstPh(id)).toBeUndefined();
  });

  it("a phone that sends a looser class (or none) is still flagged by the shop's own", async () => {
    const s = saleOf([strip(narcotic, { rx: "otc", gen: "" })]);
    const [result] = await push(shop, op(shop, "sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect((await saleDoc(s.id))?.flags).toContain("narcotic");
    // The line keeps what the phone sold it as.
    expect((await firstPh(s.id))?.rx).toBe("otc");
    const none = saleOf([strip(narcotic)]);
    await push(shop, op(shop, "sale.create", none.payload));
    expect((await saleDoc(none.id))?.flags).toContain("narcotic");
  });

  it("a phone's narcotic sale without the licence is kept and flagged", async () => {
    const s = saleOf([line(product, "narcotic")], { rx: RX });
    const [result] = await push(shop, op(shop, "sale.create", s.payload));
    expect(result.status).toBe("applied");
    expect((await saleDoc(s.id))?.flags).toContain("narcotic");
    expect((await rxDoc(s.id))?.flags).toContain("narcotic");
  });

  it("online: refused without the licence; with it and the Rx it passes; a reused Rx is refused", async () => {
    const refused = await online(shop, "owner", "sale.create", {
      id: randomUUID(),
      lines: [strip(narcotic)],
      tendered: 15_000,
      rx: RX,
    });
    expect(refused).toMatchObject({ ok: false, code: "NARCOTIC_LICENCE" });

    await push(
      shop,
      set(shop, "pharmacy.profile", {
        dncLicenceNo: "DNC-77",
        pharmacists: [],
      }),
    );
    const missing = await online(shop, "owner", "sale.create", {
      id: randomUUID(),
      lines: [strip(narcotic)],
      tendered: 15_000,
      rx: { patient: { name: "Rahim" }, doctor: { name: "" } },
    });
    expect(missing).toMatchObject({ ok: false, code: "RX_REQUIRED" });

    const id = randomUUID();
    const passed = await online(shop, "owner", "sale.create", {
      id,
      lines: [strip(narcotic)],
      tendered: 15_000,
      rx: { ...RX, rxRef: "N-1" },
    });
    expect(passed).toMatchObject({ ok: true, status: "applied" });
    expect(await rxDoc(id)).toMatchObject({ kinds: ["narcotic"] });
    expect((await saleDoc(id))?.flags).toBeUndefined();

    // The same prescription again (written differently): refused online...
    const again = await online(shop, "owner", "sale.create", {
      id: randomUUID(),
      lines: [strip(narcotic)],
      tendered: 15_000,
      rx: { ...RX, patient: { name: "  RAHIM   uddin " }, rxRef: "N-1" },
    });
    expect(again).toMatchObject({ ok: false, code: "RX_REUSED" });

    // ...and from a phone, kept and flagged.
    const s = saleOf([line(product, "narcotic")], {
      rx: { ...RX, rxRef: "N-1" },
    });
    await push(shop, op(shop, "sale.create", s.payload));
    expect((await saleDoc(s.id))?.flags).toEqual(["rxReused"]);

    // Cancelling the sales releases the prescription.
    await online(shop, "owner", "sale.void", { saleId: id, reason: "x" });
    await online(shop, "owner", "sale.void", { saleId: s.id, reason: "x" });
    const released = await online(shop, "owner", "sale.create", {
      id: randomUUID(),
      lines: [strip(narcotic)],
      tendered: 15_000,
      rx: { ...RX, rxRef: "N-1" },
    });
    expect(released).toMatchObject({ ok: true });
  });

  it("a psychotropic's reused prescription is neither refused nor flagged", async () => {
    const first = saleOf([line(product, "psychotropic")], { rx: RX });
    const second = saleOf([line(product, "psychotropic")], { rx: RX });
    await push(shop, op(shop, "sale.create", first.payload));
    await push(shop, op(shop, "sale.create", second.payload));
    expect((await saleDoc(second.id))?.flags).toBeUndefined();
    // The online counter asks whether it was used (the warning with the "মাসিক / রিপিট" chip).
    expect(await rxKeyUsed(mongo.db, shop.storeId, rxKeyOf(RX) as string)).toBe(
      true,
    );
    expect(
      await rxKeyUsed(
        mongo.db,
        shop.storeId,
        rxKeyOf({ ...RX, rxRef: "other" }) as string,
      ),
    ).toBe(false);
    // Another shop's prescriptions say nothing.
    expect(await rxKeyUsed(mongo.db, "other-shop", rxKeyOf(RX) as string)).toBe(
      false,
    );
  });

  it("a class set to `require` is refused online without details, flagged from a phone", async () => {
    await push(
      shop,
      set(shop, "pharmacy.policy", { rx: { antibiotic: "require" } }),
    );
    const refused = await online(shop, "owner", "sale.create", {
      id: randomUUID(),
      lines: [strip(antibiotic)],
      tendered: 15_000,
    });
    expect(refused).toMatchObject({ ok: false, code: "RX_REQUIRED" });
    const s = saleOf([line(product, "antibiotic")]);
    await push(shop, op(shop, "sale.create", s.payload));
    expect((await saleDoc(s.id))?.flags).toEqual(["rxMissing"]);
    await push(shop, set(shop, "pharmacy.policy", {}));
  });
});

describe("the cashier's discount cap", () => {
  let shop: Shop;
  let product: string;
  let regular: string;
  beforeAll(async () => {
    shop = await newShop(true);
    product = await addProduct(shop);
    regular = randomUUID();
    const made = await online(shop, "manager", "customer.create", {
      id: regular,
      name: "Village doctor",
      phone: "01711999999",
      discountBp: 1200,
    });
    expect(made).toMatchObject({ ok: true });
  });
  const twelve = () => line(product, null, { discount: 1200 });

  it("a cashier's 12% online needs a manager: refused; 10% and a manager's 12% pass", async () => {
    const refused = await online(shop, "cashier", "sale.create", {
      id: randomUUID(),
      lines: [twelve()],
      tendered: 10_000,
    });
    expect(refused).toMatchObject({ ok: false, code: "DISCOUNT_CAP" });
    const ten = await online(shop, "cashier", "sale.create", {
      id: randomUUID(),
      lines: [line(product, null, { discount: 1000 })],
      tendered: 10_000,
    });
    expect(ten).toMatchObject({ ok: true });
    const manager = await online(shop, "manager", "sale.create", {
      id: randomUUID(),
      lines: [twelve()],
      tendered: 10_000,
    });
    expect(manager).toMatchObject({ ok: true });
  });

  it("a customer at 12% sells through a cashier capped at 10%", async () => {
    const id = randomUUID();
    const result = await online(shop, "cashier", "sale.create", {
      id,
      lines: [twelve()],
      customerId: regular,
      tendered: 10_000,
    });
    expect(result).toMatchObject({ ok: true });
    expect((await saleDoc(id))?.flags).toBeUndefined();
  });

  it("a phone's over-cap sale is kept and flagged capExceeded (the bill discount counts too)", async () => {
    const s = saleOf([twelve()]);
    const [result] = await push(
      shop,
      op(shop, "sale.create", s.payload, { actorUserId: shop.cashier }),
    );
    expect(result.status).toBe("applied");
    expect((await saleDoc(s.id))?.flags).toEqual(["capExceeded"]);
    const bill = saleOf([line(product, null)], { discount: 1500 });
    await push(
      shop,
      op(shop, "sale.create", bill.payload, { actorUserId: shop.cashier }),
    );
    expect((await saleDoc(bill.id))?.flags).toEqual(["capExceeded"]);
  });

  it("a phone's sale is judged by the customer's share when it was made", async () => {
    const customer = randomUUID();
    const made = await online(shop, "manager", "customer.create", {
      id: customer,
      name: "Monthly patient",
      phone: "01711888888",
      discountBp: 1200,
    });
    expect(made).toMatchObject({ ok: true });
    const soldAt = new Date(Date.now() - 60_000).toISOString();
    // The phone sold at 12% (the customer's share then)...
    const s = saleOf([twelve()], {
      customerId: customer,
      customerName: "Monthly patient",
      customerBp: 1200,
    });
    // ...and the owner set the customer to 0% on another device before the phone synced.
    const lowered = await online(
      shop,
      "owner",
      "customer.update",
      { id: customer, changes: { discountBp: 0 } },
      1,
    );
    expect(lowered).toMatchObject({ ok: true });
    await push(
      shop,
      op(shop, "sale.create", s.payload, {
        actorUserId: shop.cashier,
        createdAt: soldAt,
      }),
    );
    expect((await saleDoc(s.id))?.flags).toBeUndefined();

    // A phone cannot talk its cap up: the customer not changed since the sale, its stored share
    // (0% now) is what counts, whatever the phone says.
    const later = new Date(Date.now() + 60_000).toISOString();
    const claimed = saleOf([twelve()], {
      customerId: customer,
      customerName: "Monthly patient",
      customerBp: 2000,
    });
    await push(
      shop,
      op(shop, "sale.create", claimed.payload, {
        actorUserId: shop.cashier,
        createdAt: later,
      }),
    );
    expect((await saleDoc(claimed.id))?.flags).toEqual(["capExceeded"]);
  });

  it("a grocery's cashier has no cap", async () => {
    const grocery = await newShop(false);
    const p = await addProduct(grocery);
    const result = await online(grocery, "cashier", "sale.create", {
      id: randomUUID(),
      lines: [line(p, null, { discount: 5000 })],
      tendered: 10_000,
    });
    expect(result).toMatchObject({ ok: true });
  });

  it("only an owner or manager sets a customer's own discount", async () => {
    const forbidden = await online(shop, "cashier", "customer.create", {
      id: randomUUID(),
      name: "Self-served",
      discountBp: 2000,
    });
    expect(forbidden).toMatchObject({ ok: false, status: "forbidden" });
    const update = await online(
      shop,
      "cashier",
      "customer.update",
      { id: regular, changes: { discountBp: 3000 } },
      1,
    );
    expect(update).toMatchObject({ ok: false, status: "forbidden" });

    // From a phone: the customer is kept, without the discount.
    const id = randomUUID();
    const [pushed] = await push(
      shop,
      op(
        shop,
        "customer.create",
        {
          id,
          name: "Phone customer",
          phone: "",
          address: "",
          notes: "",
          discountBp: 2000,
        },
        { actorUserId: shop.cashier },
      ),
    );
    expect(pushed.status).toBe("applied");
    const stored = await col("customers").findOne({ _id: id as never });
    expect(stored?.name).toBe("Phone customer");
    expect(stored).not.toHaveProperty("discountBp");
    expect(
      (await col("customers").findOne({ _id: regular as never }))?.discountBp,
    ).toBe(1200);
  });
});

describe("prescriptions and privacy", () => {
  let shop: Shop;
  let saleId: string;
  beforeAll(async () => {
    shop = await newShop(true);
    const product = await addProduct(shop);
    const s = saleOf([line(product, "antibiotic")], { rx: RX });
    saleId = s.id;
    await push(shop, op(shop, "sale.create", s.payload));
  });

  it("the pull strips patients unless the person may see them (asked only when needed)", async () => {
    let asked = 0;
    const stripped = await handlePull(mongo.db, shop.storeId, 0, 500, "9.9.9", {
      canSeePatients: async () => {
        asked++;
        return false;
      },
    });
    expect(asked).toBe(1);
    expect(stripped.changes.rxRecords[0]).toMatchObject({
      patient: { name: "" },
      patientHidden: true,
      doctor: { name: "Dr. Karim" },
    });
    expect(JSON.stringify(stripped.changes.rxRecords)).not.toContain("Rahim");
    const unknown = await handlePull(mongo.db, shop.storeId, 0);
    expect(JSON.stringify(unknown.changes.rxRecords)).not.toContain("Rahim");
    const full = await handlePull(mongo.db, shop.storeId, 0, 500, "9.9.9", {
      canSeePatients: async () => true,
    });
    expect(full.changes.rxRecords[0]).toMatchObject({
      patient: { name: "Rahim Uddin" },
    });
  });

  it("a cashier phone's push answer carries the prescription without its patient", async () => {
    // A shop of its own: the other tests here count this shop's prescriptions.
    const shop = await newShop(true);
    const product = await addProduct(shop);
    const s = saleOf([line(product, "antibiotic")], { rx: RX });
    const sale = op(shop, "sale.create", s.payload, {
      actorUserId: shop.cashier,
    });
    const [result] = await push(shop, sale);
    expect(result.status).toBe("applied");
    const rec = result.docs?.find((d) => d.collection === "rxRecords")?.doc;
    expect(rec).toMatchObject({
      patientHidden: true,
      doctor: { name: "Dr. Karim" },
    });
    expect(JSON.stringify(result.docs)).not.toContain("Rahim");
    // The stored record keeps the patient (owners and managers see it), and a retry of the same
    // operation (answered from the stored answer) is stripped as well.
    expect((await rxDoc(s.id))?.patient).toMatchObject({ name: "Rahim Uddin" });
    const [again] = await push(shop, sale);
    expect(again.status).toBe("duplicate");
    expect(JSON.stringify(again.docs)).not.toContain("Rahim");
    // An owner's phone gets the patient back, as it stored it.
    const own = saleOf([line(product, "antibiotic")], { rx: RX });
    const [mine] = await push(shop, op(shop, "sale.create", own.payload));
    expect(
      mine.docs?.find((d) => d.collection === "rxRecords")?.doc,
    ).toMatchObject({ patient: { name: "Rahim Uddin" } });
  });

  it("a grocery's pull never asks for prescriptions", async () => {
    const grocery = await newShop(false);
    await addProduct(grocery);
    commands.length = 0;
    let asked = 0;
    await handlePull(mongo.db, grocery.storeId, 0, 500, "9.9.9", {
      canSeePatients: async () => {
        asked++;
        return true;
      },
    });
    expect(commands.some((c) => c.collection === "rxRecords")).toBe(false);
    expect(asked).toBe(0);
  });

  it("online: the list, a sale's screen and a save's answer strip patients for a cashier", async () => {
    const cashier = { storeId: shop.storeId, canSeeCost: false };
    const owner = { ...cashier, canSeeCost: true, canSeePatients: true };
    const params = parseListParams("rxRecords", {});
    const listed = await listResource(mongo.db, "rxRecords", params, cashier);
    expect(listed.items).toHaveLength(1);
    expect(JSON.stringify(listed.items)).not.toContain("Rahim");
    const ownerList = await listResource(mongo.db, "rxRecords", params, owner);
    expect(JSON.stringify(ownerList.items)).toContain("Rahim");

    const record = await getRecord(mongo.db, "sales", saleId, cashier);
    expect(record?.extra.rxRecords?.[0]).toMatchObject({ patientHidden: true });
    const ownerRecord = await getRecord(mongo.db, "sales", saleId, owner);
    expect(ownerRecord?.extra.rxRecords?.[0]).toMatchObject({
      patient: { name: "Rahim Uddin" },
    });

    const rec = await rxDoc(saleId);
    const changes = [
      { collection: "rxRecords", doc: { ...rec, id: saleId } },
    ] as unknown as WireChange[];
    expect(
      JSON.stringify(hideCostInChanges(changes, { canSeeCost: true })),
    ).not.toContain("Rahim");
    expect(
      JSON.stringify(
        hideCostInChanges(changes, { canSeeCost: true, canSeePatients: true }),
      ),
    ).toContain("Rahim");
  });

  it("a sale without a prescription reads nothing more for its screen", async () => {
    const product = await addProduct(shop);
    const s = saleOf([line(product, null)]);
    await push(shop, op(shop, "sale.create", s.payload));
    commands.length = 0;
    await getRecord(mongo.db, "sales", s.id, {
      storeId: shop.storeId,
      canSeeCost: true,
    });
    expect(commands.some((c) => c.collection === "rxRecords")).toBe(false);
  });
});

describe("registers and profit (online)", () => {
  let shop: Shop;
  let med: string;
  let batch: string;
  const range = { from: "2020-01-01", to: "2030-12-31" };
  const viewer = () => ({
    storeId: shop.storeId,
    canSeeCost: true,
    canSeePatients: true,
    timeZone: "Asia/Dhaka",
  });
  const ok = (r: { ok: boolean }) => expect(r.ok).toBe(true);

  beforeAll(async () => {
    shop = await newShop(true);
    med = randomUUID();
    ok(
      await online(shop, "owner", "medicine.create", {
        product: {
          id: med,
          name: "Amoxil 500",
          unit: "tab",
          purchasePrice: 1000,
          sellingPrice: 1500,
          packs: [{ unit: "strip", base: 10 }],
          mrp: 15_000,
          mrpPer: 10,
          sku: "AMX-500",
        },
        pharmacy: {
          catalogId: null,
          generic: "amoxicillin",
          company: "Square",
          rxClass: "antibiotic",
        },
      }),
    );
    batch = batchIdFor(
      shop.storeId,
      med,
      batchIdentity({ batchNo: "M1", expiry: "2028-01-31" }),
    );
    ok(
      await online(shop, "owner", "purchase.create", {
        id: randomUUID(),
        supplierId: null,
        supplierName: "Depot",
        invoiceRef: "INV-9",
        date: "2026-10-02",
        lines: [
          {
            productId: med,
            productName: "Amoxil 500",
            productNameBn: "",
            unit: "strip",
            factor: 10,
            qty: 5000,
            freeQty: 1000,
            unitCost: 10_000,
            discount: 0,
            batchNo: "M1",
            expiry: "2028-01-31",
            mrp: 15_000,
            mrpPer: 10,
            batchId: batch,
          },
        ],
        discount: 0,
        paid: 50_000,
        paymentMethod: "cash",
      }),
    );
  }, 60_000);

  it("controlled, antibiotic, dispensing, purchase and profit", async () => {
    const strip = {
      productId: med,
      productName: "Amoxil 500",
      productNameBn: "",
      unit: "strip",
      factor: 10,
      qty: 1000,
      listPrice: 15_000,
      unitPrice: 15_000,
      unitCost: 0,
      discount: 0,
    };
    const sold = randomUUID();
    ok(
      await online(shop, "owner", "sale.create", {
        id: sold,
        lines: [strip],
        tendered: 15_000,
        rx: RX,
      }),
    );
    const kept = randomUUID();
    ok(
      await online(shop, "owner", "sale.create", {
        id: kept,
        lines: [{ ...strip, qty: 2000 }],
        tendered: 30_000,
      }),
    );
    ok(
      await online(shop, "owner", "saleReturn.create", {
        id: randomUUID(),
        saleId: kept,
        lines: [
          {
            itemIndex: 0,
            productId: med,
            productName: "Amoxil 500",
            unit: "tab",
            qty: 3000,
            factor: 1,
            qtyBase: 3000,
            unitPrice: 0,
          },
        ],
      }),
    );
    ok(await online(shop, "owner", "sale.void", { saleId: sold, reason: "x" }));
    const adjust = randomUUID();
    ok(
      await online(shop, "owner", "stock.adjust", {
        id: adjust,
        productId: med,
        movementId: `${adjust}:m0`,
        type: "damage",
        qtyDelta: -1000,
        note: "",
        batchId: batch,
        reason: "damaged",
      }),
    );
    ok(
      await online(shop, "owner", "batch.transfer", {
        id: randomUUID(),
        productId: med,
        fromBatchId: batch,
        toBatchId: null,
        qty: 2000,
      }),
    );

    // Controlled: every movement with a running balance that ends at the stock.
    const report = await serverRegister(mongo.db, viewer(), {
      kind: "controlled",
      productId: med,
      ...range,
    });
    if (report.kind !== "controlled") throw new Error(report.kind);
    const stock = (await col("products").findOne({ _id: med as never }))
      ?.stock as number;
    expect(report.openingBalance).toBe(0);
    expect(report.rows.at(-1)?.balance).toBe(stock);
    const kinds = report.rows.map((r) => r.kind);
    for (const k of [
      "purchase",
      "sale",
      "saleReturn",
      "saleVoid",
      "writeOff",
      "transfer",
    ])
      expect(kinds).toContain(k);
    expect(
      report.rows.find((r) => r.refId === sold && r.kind === "sale"),
    ).toMatchObject({ struck: true });
    expect(report.rows.map((r) => r.serial)).toEqual(
      report.rows.map((_, i) => i + 1),
    );

    // From a later day: the stock before it is the opening balance.
    const later = await serverRegister(mongo.db, viewer(), {
      kind: "controlled",
      productId: med,
      from: "2099-01-01",
      to: "2099-01-02",
    });
    if (later.kind !== "controlled") throw new Error(later.kind);
    expect(later.openingBalance).toBe(stock);
    expect(later.rows).toEqual([]);

    // Antibiotic: both sales (no prompt needed); the patient where one was captured.
    const antibiotic = await serverRegister(mongo.db, viewer(), {
      kind: "antibiotic",
      ...range,
    });
    if (antibiotic.kind !== "antibiotic") throw new Error(antibiotic.kind);
    expect(antibiotic.rows).toHaveLength(2);
    expect(antibiotic.rows[0]).toMatchObject({
      serial: 1,
      saleId: sold,
      patient: "Rahim Uddin",
      doctorRegNo: "A-12345",
      batchNos: ["M1"],
      qtyBase: 10_000,
      voided: true,
    });
    expect(antibiotic.rows[1]).toMatchObject({ saleId: kept, patient: "" });

    // Dispensing: the prescription, its sale cancelled.
    const dispensing = await serverRegister(mongo.db, viewer(), {
      kind: "dispensing",
      ...range,
    });
    if (dispensing.kind !== "dispensing") throw new Error(dispensing.kind);
    expect(dispensing.rows).toHaveLength(1);
    expect(dispensing.rows[0]).toMatchObject({ saleId: sold, voided: true });
    const hidden = await serverRegister(
      mongo.db,
      { ...viewer(), canSeePatients: false },
      { kind: "dispensing", ...range },
    );
    expect(JSON.stringify(hidden)).not.toContain("Rahim");

    // Purchase register: the line with its batch, free goods and maker.
    const purchases = await serverRegister(mongo.db, viewer(), {
      kind: "purchase",
      ...range,
    });
    if (purchases.kind !== "purchase") throw new Error(purchases.kind);
    expect(purchases.rows).toEqual([
      expect.objectContaining({
        serial: 1,
        supplier: "Depot",
        invoiceRef: "INV-9",
        product: "Amoxil 500",
        manufacturer: "Square",
        batchNo: "M1",
        expiry: "2028-01-31",
        qty: 5000,
        freeQty: 1000,
        tp: 10_000,
        mrp: 15_000,
      }),
    ]);

    // Profit: the sale that stands, less its return, by company and by product.
    const byCompany = await serverProfit(mongo.db, viewer(), {
      by: "company",
      ...range,
    });
    expect(byCompany.rows).toHaveLength(1);
    expect(byCompany.rows[0]).toMatchObject({
      key: "t:Square",
      qtyBase: 17_000,
      revenue: 30_000 - 4_500,
    });
    expect(byCompany.total.revenue).toBe(byCompany.rows[0].revenue);
    const byProduct = await serverProfit(mongo.db, viewer(), {
      by: "product",
      ...range,
    });
    expect(byProduct.rows[0]).toMatchObject({ key: med });
    expect(byProduct.rows[0].cost).toBe(byCompany.rows[0].cost);
  }, 60_000);

  it("a grocery answers empty registers from its store record alone", async () => {
    const grocery = await newShop(false);
    commands.length = 0;
    const report = await serverRegister(
      mongo.db,
      { storeId: grocery.storeId, canSeeCost: true, timeZone: "Asia/Dhaka" },
      { kind: "antibiotic", ...range },
    );
    expect(report).toEqual({ kind: "antibiotic", rows: [] });
    expect(commands.filter((c) => c.name === "find")).toHaveLength(1);
  });
});

describe("catalog update badges", () => {
  it("brand and box count changes since the shop last saw the row", async () => {
    const shop = await newShop(true);
    const product = await addProduct(shop);
    await col("products").updateOne(
      { _id: product as never },
      {
        $set: {
          name: "Napa 500",
          packs: [
            { unit: "strip", base: 10 },
            { unit: "box", base: 100 },
          ],
        },
      },
    );
    const catalogId = `cat-${randomUUID()}`;
    await col(CATALOG_COL.items).insertOne({
      _id: catalogId as never,
      v: 7,
      brand: "Napa Extra",
      packs: [{ inner: 10, outer: 12 }],
    });
    await col("pharmacyProducts").insertOne({
      _id: `${product}:ph` as never,
      storeId: shop.storeId,
      productId: product,
      catalogId,
      catalogSeenV: 5,
      overrides: [],
      deletedAt: null,
    });
    expect(await serverCatalogUpdates(mongo.db, shop.storeId)).toEqual([
      {
        productId: product,
        catalogId,
        update: {
          v: 7,
          brand: { to: "Napa Extra" },
          box: { from: 10, to: 12 },
        },
      },
    ]);
    await col("pharmacyProducts").updateOne(
      { _id: `${product}:ph` as never },
      { $set: { catalogSeenV: 7 } },
    );
    expect(await serverCatalogUpdates(mongo.db, shop.storeId)).toEqual([]);
  });
});

describe("licence reminders", () => {
  it("a pharmacy's dashboard gets its licence and pharmacist reminders; a grocery's nothing", async () => {
    const shop = await newShop(true);
    await push(
      shop,
      set(shop, "pharmacy.profile", {
        drugLicenceNo: "DL-1",
        drugLicenceExpiry: "2026-11-20",
        pharmacists: [
          { name: "Asha", regNo: "B-1", grade: "B", from: "2026-10-30" },
        ],
      }),
    );
    clearStoreCaches();
    const now = Date.parse("2026-11-01T06:00:00.000Z");
    const reminders = await pharmacyReminders(
      mongo.db,
      shop.storeId,
      "Asia/Dhaka",
      now,
    );
    expect(reminders?.licences).toEqual([
      expect.objectContaining({ licence: "drug", stage: 30, daysLeft: 19 }),
    ]);
    expect(reminders?.pharmacists).toEqual([
      expect.objectContaining({ name: "Asha", change: "joined" }),
    ]);

    const grocery = await newShop(false);
    commands.length = 0;
    expect(
      await pharmacyReminders(mongo.db, grocery.storeId, "Asia/Dhaka", now),
    ).toBeNull();
    expect(commands.filter((c) => c.collection === "settings")).toEqual([]);
  });
});
