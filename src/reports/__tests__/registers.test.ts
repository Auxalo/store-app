import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommand } from "@/commands/local/run";
import { getMeta } from "@/db/local/meta";
import {
  hidePatientsOnDevice,
  notePatientViewer,
  resetPatientViewer,
} from "@/db/local/rx-patients";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { PHARMACY_PROFILE_SETTING_KEY } from "@/lib/business-type";
import { pharmacyProductId } from "@/lib/catalog";
import { newId } from "@/lib/ids";
import type {
  ProfitReturn,
  ProfitSale,
  RegisterMovement,
  RegisterPurchase,
  RegisterRxRecord,
} from "@/lib/registers";
import { rxRecordForViewer, rxRecordId } from "@/lib/rx";
import * as online from "@/server/pharmacy-reports";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { rangeBounds } from "../compute";
import {
  antibioticReport,
  batchIdsOf,
  batchInfoMap,
  controlledReport,
  dispensingReport,
  olderReturnedSaleIds,
  type ProfitParams,
  profitReport,
  purchaseReport,
  type RegisterParams,
  type RegisterReport,
  type RegisterSaleDoc,
  registerCsvRows,
  saleIdsOfMovements,
} from "../registers";
import { loadProfit, loadRegister } from "../registers-local";

/**
 * The pharmacy registers and profit by company: the same rows from the phone that did the work,
 * a second phone, and the server's records (read the way the online report reads them). A device
 * that pulled prescriptions without the right to see patients never holds them.
 */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Registers Pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const TZ = "UTC";
const today = () => new Date().toISOString().slice(0, 10);

type Doc = Record<string, unknown>;
async function read(name: string, filter: Doc = {}): Promise<Doc[]> {
  return (
    await mongo.db
      .collection(name)
      .find({ storeId, ...filter })
      .toArray()
  ).map(({ _id, ...doc }) => ({ ...doc, id: String(_id) }));
}

async function batchesOn(ids: string[]) {
  return batchInfoMap((await read("batches", { _id: { $in: ids } })) as never);
}

/** The register as the server's records give it (what the online report must answer). */
async function serverRegister(
  params: RegisterParams,
  canSeePatients: boolean,
): Promise<RegisterReport> {
  const { start, end } = rangeBounds(params, TZ);
  const created = { createdAt: { $gte: start, $lt: end } };
  const viewer = (records: Doc[]) =>
    records.map(
      (r) =>
        rxRecordForViewer(
          r as never,
          canSeePatients,
        ) as unknown as RegisterRxRecord,
    );
  switch (params.kind) {
    case "antibiotic": {
      const sales = (
        (await read("sales", {
          ...created,
          "items.ph.rx": "antibiotic",
        })) as unknown as RegisterSaleDoc[]
      ).map((s) => ({ ...s, items: s.items ?? [] }));
      const records = await read("rxRecords", {
        _id: { $in: sales.map((s) => rxRecordId(s.id)) },
      });
      return antibioticReport({
        sales,
        rxRecords: viewer(records),
        batches: await batchesOn(batchIdsOf({ sales })),
      });
    }
    case "dispensing": {
      const records = await read("rxRecords", created);
      const sales = await read("sales", {
        _id: { $in: records.map((r) => r.saleId) },
      });
      return dispensingReport({
        rxRecords: viewer(records),
        sales: sales as never,
      });
    }
    case "controlled": {
      const productId = params.productId as string;
      const all = (await read("stockMovements", {
        productId,
      })) as unknown as RegisterMovement[];
      const movements = all.filter(
        (m) => m.createdAt >= start && m.createdAt < end,
      );
      const before = all
        .filter((m) => m.createdAt < start)
        .reduce((s, m) => s + m.qtyDelta, 0);
      const sales = await read("sales", {
        _id: { $in: saleIdsOfMovements(movements) },
        status: "voided",
      });
      return controlledReport({
        productId,
        movements,
        before,
        voidedSaleIds: new Set(sales.map((s) => s.id as string)),
        batches: await batchesOn(batchIdsOf({ movements })),
      });
    }
    case "purchase": {
      const purchases = (await read("purchases", {
        date: { $gte: params.from, $lte: params.to },
      })) as unknown as RegisterPurchase[];
      const ph = await read("pharmacyProducts");
      const maker = new Map(
        ph.map((p) => [p.productId as string, (p.company as string) ?? ""]),
      );
      return purchaseReport({
        purchases: purchases.map((p) => ({
          ...p,
          items: p.items.map((i) => ({ ...i, expiry: i.expiry ?? null })),
        })),
        manufacturerOf: (id) => maker.get(id) ?? "",
        batches: await batchesOn(batchIdsOf({ purchases })),
      });
    }
  }
}

async function serverProfit(params: ProfitParams) {
  const { start, end } = rangeBounds(params, TZ);
  const created = { createdAt: { $gte: start, $lt: end } };
  const sales = (await read("sales", created)) as unknown as ProfitSale[];
  const returns = (await read("returns", created)) as unknown as Array<
    ProfitReturn & { id: string }
  >;
  const older = (await read("sales", {
    _id: { $in: olderReturnedSaleIds(sales, returns) },
  })) as unknown as ProfitSale[];
  return profitReport({
    by: params.by,
    sales,
    returns,
    older,
    pharmacy: (await read("pharmacyProducts")) as never,
  });
}

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);

async function medicine(
  d: Device,
  name: string,
  rxClass: string,
  company: string,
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
    pharmacy: { catalogId: null, rxClass, company },
    opening: {
      qty: 100_000,
      batchId: batchIdFor(
        storeId,
        id,
        batchIdentity({ batchNo: "OP1", expiry: "2030-12-31" }),
      ),
      batchNo: "OP1",
      expiry: "2030-12-31",
      unitCost: 600,
    },
  });
  return id;
}

const line = (productId: string, name: string, qty = 5_000) => ({
  productId,
  productName: name,
  unit: "tab",
  qty,
  factor: 1,
  listPrice: 1_000,
  unitPrice: 1_000,
  discount: 0,
});

const rx = {
  patient: { name: "Rahim", age: 40 },
  doctor: { name: "Dr. Karim", regNo: "A-1" },
};

describe("the registers from a phone, another phone and the server", () => {
  it("agree, and a pulled prescription comes without its patient", async () => {
    const a = await createDevice(mongo, storeId, "owner", ownerId);
    const b = await createDevice(mongo, storeId, "owner", ownerId);
    await run(a, "setting.set", {
      key: PHARMACY_PROFILE_SETTING_KEY,
      value: { dncLicenceNo: "DNC-1" },
    });
    const zimax = await medicine(a, "Zimax 500", "antibiotic", "Square");
    const morph = await medicine(a, "Morphin 10", "narcotic", "Acme");

    await run(a, "purchase.create", {
      id: newId(),
      date: today(),
      lines: [
        {
          productId: morph,
          productName: "Morphin 10",
          unit: "tab",
          factor: 1,
          qty: 50_000,
          freeQty: 5_000,
          unitCost: 700,
          discount: 0,
          batchNo: "MX-1",
          expiry: "2029-06-30",
          mrp: 1_000,
          mrpPer: 1,
        },
      ],
      paid: 35_000,
    });

    const antibioticRx = newId();
    await run(a, "sale.create", {
      id: antibioticRx,
      lines: [line(zimax, "Zimax 500")],
      tendered: 100_000,
      rx,
    });
    await run(a, "sale.create", {
      id: newId(),
      lines: [line(zimax, "Zimax 500", 3_000)],
      tendered: 100_000,
    });
    const narcotic = newId();
    await run(a, "sale.create", {
      id: narcotic,
      lines: [line(morph, "Morphin 10", 2_000)],
      tendered: 100_000,
      rx: { ...rx, patient: { name: "Karim" }, rxDate: "2026-12-01" },
    });
    await run(a, "sale.void", { saleId: narcotic, reason: "wrong" });
    const kept = newId();
    await run(a, "sale.create", {
      id: kept,
      lines: [line(morph, "Morphin 10", 4_000)],
      tendered: 100_000,
      discount: 400,
      rx: { ...rx, patient: { name: "Karim" }, rxDate: "2026-12-01" },
    });
    await run(a, "saleReturn.create", {
      id: newId(),
      saleId: kept,
      lines: [
        {
          itemIndex: 0,
          productId: morph,
          productName: "Morphin 10",
          productNameBn: "",
          unit: "tab",
          qty: 1_000,
          unitPrice: 900,
        },
      ],
      cashBack: 900,
    });
    const adjust = newId();
    await run(a, "stock.adjust", {
      id: adjust,
      movementId: `${adjust}:m0`,
      productId: morph,
      type: "damage",
      qtyDelta: -1_000,
      batchId: batchIdFor(
        storeId,
        morph,
        batchIdentity({ batchNo: "MX-1", expiry: "2029-06-30" }),
      ),
      reason: "damaged",
    });

    const all = (kind: RegisterParams["kind"]): RegisterParams => ({
      kind,
      from: "2000-01-01",
      to: today(),
      ...(kind === "controlled" ? { productId: morph } : {}),
    });
    const kinds = [
      "antibiotic",
      "dispensing",
      "controlled",
      "purchase",
    ] as const;
    const full = { canSeePatients: true, companyName: () => undefined };
    const before = new Map<string, RegisterReport>();
    for (const kind of kinds)
      before.set(kind, await loadRegister(a.db, all(kind), TZ, full));
    const profit = { by: "company", from: "2000-01-01", to: today() } as const;
    const profitBefore = await loadProfit(a.db, profit, TZ);

    await a.sync();
    await b.sync();

    // A device pulling without the right to see patients (the test transport says nothing of the
    // person) holds every record without them, though the server keeps them.
    const pulled = await b.db.rxRecords.toArray();
    expect(pulled).toHaveLength(3);
    expect(pulled.every((r) => r.patientHidden && r.patient.name === "")).toBe(
      true,
    );
    expect(
      (await read("rxRecords")).map(
        (r) => (r.patient as { name: string }).name,
      ),
    ).toEqual(expect.arrayContaining(["Rahim", "Karim"]));
    // The cancelled sale's prescription is released (the server marks its record).
    expect(
      (await read("rxRecords", { _id: rxRecordId(narcotic) }))[0]?.voided,
    ).toBe(true);

    for (const kind of kinds) {
      const onServer = await serverRegister(all(kind), true);
      expect(before.get(kind)).toEqual(onServer);
      const hidden = await serverRegister(all(kind), false);
      expect(await loadRegister(b.db, all(kind), TZ, full)).toEqual(hidden);
      expect(await loadRegister(a.db, all(kind), TZ, full)).toEqual(hidden);
    }
    // The online report (src/server/pharmacy-reports.ts) answers the same.
    const viewer = (canSeePatients: boolean) => ({
      storeId,
      canSeeCost: true,
      canSeePatients,
      timeZone: TZ,
    });
    for (const kind of kinds) {
      expect(
        await online.serverRegister(mongo.db, viewer(true), all(kind)),
      ).toEqual(before.get(kind));
      expect(
        await online.serverRegister(mongo.db, viewer(false), all(kind)),
      ).toEqual(await serverRegister(all(kind), false));
    }
    expect(await online.serverProfit(mongo.db, viewer(true), profit)).toEqual(
      profitBefore,
    );
    expect(await loadProfit(b.db, profit, TZ)).toEqual(profitBefore);
    expect(await serverProfit(profit)).toEqual(profitBefore);
    const byProduct = { ...profit, by: "product" } as const;
    expect(await serverProfit(byProduct)).toEqual(
      await loadProfit(a.db, byProduct, TZ),
    );

    // What the rows say.
    const antibiotic = before.get("antibiotic");
    expect(antibiotic?.kind === "antibiotic" && antibiotic.rows).toMatchObject([
      { serial: 1, saleId: antibioticRx, patient: "Rahim", batchNos: ["OP1"] },
      { serial: 2, patient: "", qtyBase: 3_000 },
    ]);
    const controlled = before.get("controlled");
    if (controlled?.kind !== "controlled") throw new Error("controlled");
    expect(controlled.rows.map((r) => [r.kind, r.balance, r.struck])).toEqual([
      ["opening", 100_000, false],
      ["purchase", 155_000, false],
      ["sale", 153_000, true],
      ["saleVoid", 155_000, false],
      ["sale", 151_000, false],
      ["saleReturn", 152_000, false],
      ["writeOff", 151_000, false],
    ]);
    expect(controlled.rows.at(-1)?.balance).toBe(
      (await a.db.products.get(morph))?.stock,
    );
    const dispensing = before.get("dispensing");
    expect(dispensing?.kind === "dispensing" && dispensing.rows).toMatchObject([
      { serial: 1, patient: "Rahim", kinds: ["antibiotic"], voided: false },
      { serial: 2, patient: "Karim", kinds: ["narcotic"], voided: true },
      { serial: 3, patient: "Karim", kinds: ["narcotic"], voided: false },
    ]);
    const purchase = before.get("purchase");
    expect(purchase?.kind === "purchase" && purchase.rows).toMatchObject([
      {
        serial: 1,
        product: "Morphin 10",
        manufacturer: "Acme",
        batchNo: "MX-1",
        expiry: "2029-06-30",
        qty: 50_000,
        freeQty: 5_000,
        tp: 700,
      },
    ]);
    // Money in taka, as every export (৳7.00 TP, ৳10.00 MRP), not poisha.
    expect(registerCsvRows(purchase as RegisterReport)[0]).toMatchObject({
      qty: 50,
      freeQty: 5,
      tp: 7,
      mrp: 10,
    });
    expect(profitBefore.rows.map((r) => r.key).sort()).toEqual([
      "t:Acme",
      "t:Square",
    ]);
    // The pharmacy record a company comes from is the medicine's own.
    expect(
      await a.db.pharmacyProducts.get(pharmacyProductId(morph)),
    ).toMatchObject({ company: "Acme" });
  });

  it("a cashier's prescription reaches the owner's offline register with its patient", async () => {
    const cashierId = await mongo.seedUser(storeId, "cashier");
    // One counter PC shared by a cashier and the owner, and the owner's second device.
    const counter = await createDevice(mongo, storeId, "owner", ownerId);
    const owners = await createDevice(mongo, storeId, "owner", ownerId);
    await counter.sync();
    const zimax = await medicine(counter, "Cefix 200", "antibiotic", "Beta");
    // (A medicine needs an owner; the cashier sells it.)
    const cashier = {
      ...counter,
      ctx: { ...counter.ctx, role: "cashier" as const, actorUserId: cashierId },
    };
    try {
      notePatientViewer(false);
      const saleId = newId();
      await run(cashier, "sale.create", {
        id: saleId,
        lines: [line(zimax, "Cefix 200")],
        tendered: 100_000,
        rx: { ...rx, patient: { name: "Rahima Begum" } },
      });
      // The counter keeps it without the patient; the server has it.
      expect(
        (await counter.db.rxRecords.get(rxRecordId(saleId)))?.patientHidden,
      ).toBe(true);
      await counter.sync();
      expect(
        (await counter.db.rxRecords.get(rxRecordId(saleId)))?.patient.name,
      ).toBe("");

      // The owner unlocks the counter (the server sees them working): the next sync fetches the
      // patients the counter kept without, and the offline register shows what the online one does.
      notePatientViewer(true);
      counter.server.seesPatients = true;
      await counter.sync();
      const params: RegisterParams = {
        kind: "dispensing",
        from: "2000-01-01",
        to: today(),
      };
      const full = { canSeePatients: true };
      const offline = await loadRegister(counter.db, params, TZ, full);
      const viewer = {
        storeId,
        canSeeCost: true,
        canSeePatients: true,
        timeZone: TZ,
      };
      expect(offline).toEqual(
        await online.serverRegister(mongo.db, viewer, params),
      );
      expect(
        offline.kind === "dispensing" &&
          offline.rows.find((r) => r.saleId === saleId),
      ).toMatchObject({ patient: "Rahima Begum", patientHidden: false });
      expect(await getMeta(counter.db, "rxPatientsHidden")).toBe(false);

      // A stripped copy arriving later (a pull for no one) never erases a patient the owner holds.
      counter.server.seesPatients = false;
      await owners.sync();
      await run(owners, "sale.void", { saleId, reason: "x" });
      await owners.sync();
      await counter.sync();
      const voided = await counter.db.rxRecords.get(rxRecordId(saleId));
      expect(voided?.voided).toBe(true);
      expect(voided?.patient.name).toBe("Rahima Begum");
      expect(voided?.patientHidden).toBeUndefined();

      // The cashier takes over: the counter's copies lose their patients at once.
      notePatientViewer(false);
      await hidePatientsOnDevice(counter.db);
      const kept = await counter.db.rxRecords.toArray();
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.every((r) => r.patientHidden && !r.patient.name)).toBe(true);
      // ...and nothing is fetched for them.
      counter.server.seesPatients = true;
      await counter.sync();
      expect(
        (await counter.db.rxRecords.get(rxRecordId(saleId)))?.patient.name,
      ).toBe("");
    } finally {
      resetPatientViewer();
    }
  });
});
