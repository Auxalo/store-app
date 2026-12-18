import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import type { OutboxOp } from "@/db/local/types";
import { KNOWN_ITEMS } from "@/features/pharmacy/catalog/__tests__/fixtures";
import { CATALOG_META, CatalogDB } from "@/features/pharmacy/catalog/db";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import {
  BUSINESS_TYPE_SETTING_KEY,
  PHARMACY_POLICY_SETTING_KEY,
  PHARMACY_PROFILE_SETTING_KEY,
} from "@/lib/business-type";
import { newId } from "@/lib/ids";
import { rxKeyOf, rxRecordId } from "@/lib/rx";
import { loadRegister } from "@/reports/registers-local";
import { createdRecords, undoLocalEffects } from "@/sync/undo";
import { runCommand } from "../run";
import { rxReuseOnDevice, rxUsedOnDevice } from "../sales";

/**
 * The counter's pharmacy rules on one device (Phase 2 §2–4): the Rx record a sale writes (and what
 * a cashier's device keeps of it), the levels per class, the narcotic gate with the DNC licence, one
 * purchase per narcotic prescription, the cashier's discount cap and the customer's own discount,
 * a line's note, and undo. A grocery shop's sales are untouched.
 */

const STORE = "store-1";
type Role = "owner" | "manager" | "cashier";

async function catalog() {
  const db = new CatalogDB(`rx-catalog-${newId()}`);
  await db.items.bulkPut(KNOWN_ITEMS.map(({ t: _t, ...row }) => row) as never);
  await db.meta.put({
    key: CATALOG_META.state,
    value: { version: 7, schema: 1, importedAt: "", items: 0 },
  });
  return db;
}

async function device(role: Role = "owner") {
  const db = new StoreDB(`rx-${newId()}`);
  const catalogDb = await catalog();
  return {
    db,
    catalogDb,
    ctx: {
      storeId: STORE,
      actorUserId: `${role}-1`,
      role,
      deviceId: newId(),
      catalogDb,
    },
  };
}
type Device = Awaited<ReturnType<typeof device>>;

const as = (d: Device, role: Role): Device => ({
  ...d,
  ctx: { ...d.ctx, role, actorUserId: `${role}-1` },
});
const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);

async function setting(d: Device, key: string, value: unknown) {
  await d.db.settings.put({
    id: key,
    key,
    value,
    storeId: STORE,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deviceId: "d",
  } as never);
}
const pharmacyShop = (d: Device) =>
  setting(d, BUSINESS_TYPE_SETTING_KEY, "pharmacy");
const dncLicence = (d: Device) =>
  setting(d, PHARMACY_PROFILE_SETTING_KEY, { dncLicenceNo: "DNC-123" });

/** A medicine (tablets; ৳10 each), from the catalog item or a custom one with its own class. */
async function addMedicine(
  d: Device,
  pharmacy: Record<string, unknown>,
  name = "Med",
) {
  const id = newId();
  await run(d, "medicine.create", {
    product: {
      id,
      name,
      unit: "tab",
      sellingPrice: 1_000,
      purchasePrice: 600,
    },
    pharmacy,
    opening: {
      qty: 1_000_000,
      batchId: batchIdFor(
        STORE,
        id,
        batchIdentity({ batchNo: "B1", expiry: "2030-12-31" }),
      ),
      batchNo: "B1",
      expiry: "2030-12-31",
    },
  });
  return id;
}

const line = (productId: string, extra: Record<string, unknown> = {}) => ({
  productId,
  productName: "Med",
  unit: "tab",
  qty: 10_000,
  factor: 1,
  listPrice: 1_000,
  unitPrice: 1_000,
  discount: 0,
  ...extra,
});

async function sell(
  d: Device,
  lines: unknown[],
  extra: Record<string, unknown> = {},
) {
  const id = newId();
  await run(d, "sale.create", { id, lines, tendered: 100_000_000, ...extra });
  return id;
}

const fullRx = {
  patient: { name: "Rahim Uddin", age: 40, phone: "01711000001" },
  doctor: { name: "Dr. Karim", regNo: "A-12345" },
  rxDate: "2026-12-01",
  rxRef: "আরএক্স-12",
};

const lastOp = async (d: Device) =>
  (await d.db.outbox.toArray()).at(-1) as OutboxOp;

describe("antibiotics", () => {
  it("sell with no prescription and no extra step, and appear in the antibiotic register", async () => {
    const d = await device();
    const zimax = await addMedicine(d, { catalogId: "i-zimax" }, "Zimax 500");
    const saleId = await sell(d, [line(zimax)]);
    expect(await d.db.rxRecords.count()).toBe(0);
    expect((await d.db.saleItems.toArray())[0].ph?.rx).toBe("antibiotic");

    const today = new Date().toISOString().slice(0, 10);
    const register = await loadRegister(
      d.db,
      { kind: "antibiotic", from: "2000-01-01", to: today },
      "UTC",
      { canSeePatients: true },
    );
    expect(register).toMatchObject({
      kind: "antibiotic",
      rows: [{ serial: 1, saleId, patient: "", seller: "owner-1" }],
    });
  });

  it("keep the patient and doctor when given, and a cashier's device keeps them without the patient", async () => {
    const d = await device();
    const zimax = await addMedicine(d, { catalogId: "i-zimax" });
    const saleId = await sell(d, [line(zimax)], { rx: fullRx });
    const record = await d.db.rxRecords.get(rxRecordId(saleId));
    expect(record).toMatchObject({
      saleId,
      kinds: ["antibiotic"],
      patient: { name: "Rahim Uddin", age: 40 },
      doctor: { name: "Dr. Karim", regNo: "A-12345" },
      lines: [{ productId: zimax, qtyBase: 10_000, rx: "antibiotic" }],
    });
    // An antibiotic's record keeps no reuse key (nothing to guess the patient from).
    expect(record?.rxKey).toBeUndefined();
    expect(record?.patientHidden).toBeUndefined();
    // The operation names it, so the server writes it and an overlay finds it.
    expect((await lastOp(d)).entityIds).toContain(rxRecordId(saleId));
    expect((await lastOp(d)).payload).toMatchObject({ rx: fullRx });

    const c = as(d, "cashier");
    const second = await sell(c, [line(zimax)], { rx: fullRx });
    const stripped = await d.db.rxRecords.get(rxRecordId(second));
    expect(stripped).toMatchObject({
      patient: { name: "" },
      patientHidden: true,
    });
    // The device notes it keeps one without its patient (fetched again for an owner).
    expect(await getMeta(d.db, "rxPatientsHidden")).toBe(true);
    // (The operation still carries the patient to the server.)
    expect((await lastOp(c)).payload).toMatchObject({ rx: fullRx });
  });

  it("set to `ask`: need the prescription or a reason", async () => {
    const d = await device();
    await setting(d, PHARMACY_POLICY_SETTING_KEY, {
      rx: { antibiotic: "ask" },
    });
    const zimax = await addMedicine(d, { catalogId: "i-zimax" });
    await expect(sell(d, [line(zimax)])).rejects.toThrow(
      "CONFLICT:RX_REQUIRED",
    );
    const id = await sell(d, [line(zimax)], {
      rx: {
        patient: { name: "" },
        doctor: { name: "" },
        noRxReason: "repeat",
      },
    });
    expect(await d.db.rxRecords.get(rxRecordId(id))).toMatchObject({
      noRxReason: "repeat",
    });
    expect((await d.db.rxRecords.get(rxRecordId(id)))?.rxKey).toBeUndefined();
  });
});

describe("narcotics", () => {
  it("need the DNC licence and the full prescription, and each prescription buys once", async () => {
    const d = await device();
    const med = await addMedicine(d, { catalogId: null, rxClass: "narcotic" });

    await expect(sell(d, [line(med)], { rx: fullRx })).rejects.toThrow(
      "CONFLICT:NARCOTIC_LICENCE",
    );
    await dncLicence(d);
    await expect(sell(d, [line(med)])).rejects.toThrow("CONFLICT:RX_REQUIRED");
    await expect(
      sell(d, [line(med)], {
        rx: { ...fullRx, doctor: { name: "Dr. Karim" } },
      }),
    ).rejects.toThrow("CONFLICT:RX_REQUIRED");
    // Without its date or its no., one paper could pass as two (or two as one): refused.
    await expect(
      sell(d, [line(med)], {
        rx: { ...fullRx, rxDate: undefined, rxRef: undefined },
      }),
    ).rejects.toThrow("CONFLICT:RX_REQUIRED");

    const first = await sell(d, [line(med)], { rx: fullRx });
    expect(await rxUsedOnDevice(d.db, rxKeyOf(fullRx) as string)).toBe(true);
    // The same prescription, typed a little differently (case, spaces, Bangla digits): blocked.
    const again = {
      ...fullRx,
      patient: { name: "  rahim   UDDIN " },
      rxRef: "আরএক্স-১২",
    };
    await expect(sell(d, [line(med)], { rx: again })).rejects.toThrow(
      "CONFLICT:RX_REUSED",
    );
    await expect(
      sell(d, [line(med)], { rx: { ...again, repeat: true } }),
    ).rejects.toThrow("CONFLICT:RX_REUSED");

    // A cancelled sale releases its prescription.
    await run(d, "sale.void", { saleId: first, reason: "wrong" });
    expect(await rxUsedOnDevice(d.db, rxKeyOf(fullRx) as string)).toBe(false);
    expect((await d.db.rxRecords.get(rxRecordId(first)))?.voided).toBe(true);
    // A refused cancellation holds the prescription again.
    const voidOp = await lastOp(d);
    await d.db.transaction("rw", d.db.tables, () =>
      undoLocalEffects(d.db, voidOp),
    );
    expect(
      (await d.db.rxRecords.get(rxRecordId(first)))?.voided,
    ).toBeUndefined();
    expect(await rxUsedOnDevice(d.db, rxKeyOf(fullRx) as string)).toBe(true);
    await run(d, "sale.void", { saleId: first, reason: "wrong" });
    await sell(d, [line(med)], { rx: again });
  });

  it("a refused sale takes its record with it, so the prescription can be used again", async () => {
    const d = await device();
    await dncLicence(d);
    const med = await addMedicine(d, { catalogId: null, rxClass: "narcotic" });
    const id = await sell(d, [line(med)], { rx: fullRx });
    const op = await lastOp(d);
    await d.db.transaction("rw", d.db.tables, async () => {
      await undoLocalEffects(d.db, op);
      await d.db.sales.delete(id);
      expect(createdRecords(op)).toEqual([]);
    });
    expect(await d.db.rxRecords.get(rxRecordId(id))).toBeUndefined();
    await sell(d, [line(med)], { rx: fullRx });
  });

  it("psychotropics: a reused prescription only warns (the sale goes through)", async () => {
    const d = await device();
    const med = await addMedicine(d, {
      catalogId: null,
      rxClass: "psychotropic",
    });
    const need = { narcotic: false, psychotropic: true };
    expect(await rxReuseOnDevice(d.db, fullRx, need)).toBe("ok");
    await sell(d, [line(med)], { rx: fullRx });
    // The counter warns ("মাসিক / রিপিট" chip); ticked, it does not.
    expect(await rxReuseOnDevice(d.db, fullRx, need)).toBe("warn");
    expect(await rxReuseOnDevice(d.db, { ...fullRx, repeat: true }, need)).toBe(
      "ok",
    );
    await sell(d, [line(med)], { rx: fullRx });
    expect(await d.db.rxRecords.count()).toBe(2);
  });
});

describe("the cashier's discount cap (pharmacy)", () => {
  /** 10 tablets at ৳10: ৳100, 12% off is ৳12. */
  const twelvePercent = (productId: string) =>
    line(productId, { discount: 1_200 });

  it("a cashier giving 12% needs a manager; a manager may; 10% is within", async () => {
    const d = await device();
    await pharmacyShop(d);
    const med = await addMedicine(d, { catalogId: "i-napa" });
    const c = as(d, "cashier");
    await expect(sell(c, [twelvePercent(med)])).rejects.toThrow(
      "CONFLICT:DISCOUNT_CAP",
    );
    // The same as a bill discount, or a price typed below the list price.
    await expect(sell(c, [line(med)], { discount: 1_200 })).rejects.toThrow(
      "CONFLICT:DISCOUNT_CAP",
    );
    await sell(c, [line(med, { discount: 1_000 })]);
    await sell(as(d, "manager"), [twelvePercent(med)]);
  });

  it("a customer at 12% sells through a cashier capped at 10%", async () => {
    const d = await device();
    await pharmacyShop(d);
    const med = await addMedicine(d, { catalogId: "i-napa" });
    const customerId = newId();
    await run(as(d, "manager"), "customer.create", {
      id: customerId,
      name: "Regular",
      phone: "01711000009",
      discountBp: 1_200,
    });
    expect((await d.db.customers.get(customerId))?.discountBp).toBe(1_200);
    await sell(as(d, "cashier"), [twelvePercent(med)], { customerId });
    // The share the device applied goes with the sale (the server judges a phone's cap by it when
    // the customer was changed after the sale was made).
    expect((await lastOp(d)).payload).toMatchObject({ customerBp: 1_200 });
    // A sale without a customer says nothing of it.
    await sell(as(d, "cashier"), [line(med)]);
    expect((await lastOp(d)).payload).not.toHaveProperty("customerBp");
  });

  it("only an owner or manager sets a customer's own discount", async () => {
    const d = await device();
    const c = as(d, "cashier");
    await expect(
      run(c, "customer.create", {
        id: newId(),
        name: "X",
        phone: "01711000010",
        discountBp: 500,
      }),
    ).rejects.toThrow("PERMISSION_DENIED");
    const id = newId();
    await run(c, "customer.create", {
      id,
      name: "Y",
      phone: "01711000011",
    });
    await expect(
      run(c, "customer.update", { id, changes: { discountBp: 500 } }),
    ).rejects.toThrow("PERMISSION_DENIED");
    // Sent back unchanged (the form sends every field): fine.
    await run(c, "customer.update", {
      id,
      changes: { name: "Y2", discountBp: 0 },
    });
    await run(as(d, "owner"), "customer.update", {
      id,
      changes: { discountBp: 500 },
    });
    expect((await d.db.customers.get(id))?.discountBp).toBe(500);
  });

  it("a grocery cashier's discounts are as they always were", async () => {
    const d = await device("cashier");
    const id = newId();
    await run(as(d, "owner"), "product.create", {
      id,
      name: "Milk",
      sellingPrice: 1_000,
      purchasePrice: 800,
      openingStock: 100_000,
      openingMovementId: newId(),
    });
    await sell(d, [{ ...line(id), productName: "Milk", unit: "pcs" }], {
      discount: 5_000,
    });
    expect(await d.db.rxRecords.count()).toBe(0);
  });
});

describe("a line's note", () => {
  it("is kept on the sale line (an alternative given in place of another)", async () => {
    const d = await device();
    const med = await addMedicine(d, { catalogId: "i-ace" }, "Ace 500");
    await sell(d, [line(med, { lineNote: "Napa-র বদলে" })]);
    expect((await d.db.saleItems.toArray())[0].lineNote).toBe("Napa-র বদলে");
  });
});
