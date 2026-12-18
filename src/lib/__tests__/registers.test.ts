import { describe, expect, it } from "vitest";
import {
  antibioticRegister,
  controlledKindOf,
  controlledRegister,
  dispensingRegister,
  profitBy,
  purchaseRegister,
  type RegisterMovement,
} from "../registers";

describe("antibiotic register", () => {
  it("every antibiotic line, serials by time, voided sales kept", () => {
    const rows = antibioticRegister({
      sales: [
        {
          id: "s2",
          invoiceNo: "INV-2",
          createdAt: "2026-12-17T11:00:00Z",
          createdBy: "u2",
          status: "voided",
          items: [
            {
              productId: "p1",
              productName: "Azithro 500",
              unit: "strip",
              qty: 1000,
              factor: 3,
              ph: { rx: "antibiotic", gen: "Azithromycin" },
            },
          ],
        },
        {
          id: "s1",
          invoiceNo: "INV-1",
          createdAt: "2026-12-17T10:00:00Z",
          createdBy: "u1",
          status: "active",
          items: [
            {
              productId: "p2",
              productName: "Napa",
              unit: "tab",
              qty: 2000,
              ph: { rx: "otc", gen: "Paracetamol" },
            },
            {
              productId: "p3",
              productName: "Cef-3",
              unit: "cap",
              qty: 7000,
              batches: [
                { batchId: "b_1", qty: 5000 },
                { batchId: "b_2", qty: 2000, batchNo: "Y2" },
                { batchId: null, qty: 0 },
              ],
              ph: { rx: "antibiotic", gen: "Cefixime" },
            },
          ],
        },
      ],
      rxBySale: new Map([
        [
          "s1",
          {
            saleId: "s1",
            patient: { name: "Rahima" },
            doctor: { name: "Dr. Alam", regNo: "A-1" },
          },
        ],
      ]),
      batches: new Map([["b_1", { batchNo: "X1", expiry: "2027-06-30" }]]),
    });
    expect(rows).toEqual([
      {
        serial: 1,
        saleId: "s1",
        itemIndex: 1,
        date: "2026-12-17T10:00:00Z",
        invoiceNo: "INV-1",
        patient: "Rahima",
        patientHidden: false,
        doctor: "Dr. Alam",
        doctorRegNo: "A-1",
        medicine: "Cef-3",
        generic: "Cefixime",
        batchNos: ["X1", "Y2"],
        qtyBase: 7000,
        qty: 7000,
        unit: "cap",
        seller: "u1",
        voided: false,
      },
      {
        serial: 2,
        saleId: "s2",
        itemIndex: 0,
        date: "2026-12-17T11:00:00Z",
        invoiceNo: "INV-2",
        patient: "",
        patientHidden: false,
        doctor: "",
        doctorRegNo: "",
        medicine: "Azithro 500",
        generic: "Azithromycin",
        batchNos: [],
        qtyBase: 3000,
        qty: 1000,
        unit: "strip",
        seller: "u2",
        voided: true,
      },
    ]);
  });
});

describe("dispensing register", () => {
  it("every Rx record, voided ones struck, flags merged", () => {
    const rows = dispensingRegister({
      records: [
        {
          id: "s2:rx",
          saleId: "s2",
          invoiceNo: "INV-2",
          kinds: ["narcotic"],
          patient: { name: "" },
          patientHidden: true,
          doctor: { name: "Dr. B", regNo: "B-2" },
          lines: [{ productName: "Morphine", qtyBase: 10_000 }],
          createdBy: "u1",
          createdAt: "2026-12-17T12:00:00Z",
        },
        {
          id: "s1:rx",
          saleId: "s1",
          invoiceNo: "INV-1",
          kinds: ["psychotropic", "bogus"],
          patient: { name: "Karim", age: 40, phone: "017" },
          doctor: { name: "Dr. A" },
          rxDate: "2026-12-01",
          repeat: true,
          lines: [{ productName: "Clonazepam", qtyBase: 30_000 }],
          flags: ["rxReused"],
          createdBy: "u1",
          createdAt: "2026-12-17T09:00:00Z",
        },
      ],
      voidedSaleIds: new Set(["s2"]),
      saleFlags: new Map([["s1", ["rxReused", "capExceeded"]]]),
    });
    expect(rows.map((r) => [r.serial, r.saleId, r.voided])).toEqual([
      [1, "s1", false],
      [2, "s2", true],
    ]);
    expect(rows[0]).toMatchObject({
      kinds: ["psychotropic"],
      patient: "Karim",
      patientAge: 40,
      repeat: true,
      flags: ["rxReused", "capExceeded"],
      medicines: [{ name: "Clonazepam", qtyBase: 30_000 }],
    });
    expect(rows[1]).toMatchObject({ patient: "", doctorRegNo: "B-2" });
  });
});

describe("controlled register", () => {
  const m = (
    id: string,
    createdAt: string,
    type: string,
    qtyDelta: number,
    extra: Partial<RegisterMovement> = {},
  ): RegisterMovement => ({
    id,
    productId: "p",
    type,
    qtyDelta,
    createdAt,
    createdBy: "u1",
    ...extra,
  });

  it("all movements, running balance, a voided sale struck but kept", () => {
    const movements = [
      m("m1", "2026-12-01", "purchase", 100_000, {
        refType: "purchase",
        refId: "pu1",
        note: "P-1",
        batchId: "b_1",
      }),
      m("m2", "2026-12-02", "sale", -10_000, {
        refType: "sale",
        refId: "s1",
        note: "INV-1",
        batchId: "b_1",
      }),
      m("m3", "2026-12-03", "sale_return", 2000, {
        refType: "sale_return",
        refId: "r1",
      }),
      m("m4", "2026-12-04", "sale_return", 10_000, {
        refType: "sale_void",
        refId: "s1",
      }),
      m("m5", "2026-12-05", "adjustment", -5000, { reason: "expired" }),
      m("m6", "2026-12-05", "damage", -1000),
      m("m7a", "2026-12-06", "transfer", -3000, { batchId: "b_1" }),
      m("m7b", "2026-12-06", "transfer", 3000, { batchId: "b_2" }),
      m("m8", "2026-12-07", "purchase_return", -4000),
      m("m9", "2026-12-08", "purchase", -50_000, { refType: "purchase_void" }),
      m("m10", "2026-12-09", "sale_return", -2000, { refType: "return_void" }),
      m("m11", "2026-12-10", "adjustment", 500),
    ];
    const rows = controlledRegister(movements, {
      voidedSaleIds: new Set(["s1"]),
      batches: new Map([["b_1", { batchNo: "X1", expiry: "2027-01-31" }]]),
    });
    expect(
      rows.map((r) => [
        r.serial,
        r.kind,
        r.qtyIn,
        r.qtyOut,
        r.balance,
        r.struck,
      ]),
    ).toEqual([
      [1, "purchase", 100_000, 0, 100_000, false],
      [2, "sale", 0, 10_000, 90_000, true],
      [3, "saleReturn", 2000, 0, 92_000, false],
      [4, "saleVoid", 10_000, 0, 102_000, false],
      [5, "writeOff", 0, 5000, 97_000, false],
      [6, "writeOff", 0, 1000, 96_000, false],
      [7, "transfer", 0, 3000, 93_000, false],
      [8, "transfer", 3000, 0, 96_000, false],
      [9, "purchaseReturn", 0, 4000, 92_000, false],
      [10, "purchaseVoid", 0, 50_000, 42_000, false],
      [11, "returnVoid", 0, 2000, 40_000, false],
      [12, "adjustment", 500, 0, 40_500, false],
    ]);
    // The balance ends at the sum of the ledger: the product's stock.
    expect(rows.at(-1)?.balance).toBe(
      movements.reduce((s, x) => s + x.qtyDelta, 0),
    );
    expect(rows[0]).toMatchObject({ refNo: "P-1", batchNo: "X1" });
  });

  it("starts from an opening balance for a period", () => {
    const rows = controlledRegister([m("a", "2026-12-01", "sale", -1000)], {
      openingBalance: 5000,
    });
    expect(rows[0].balance).toBe(4000);
  });

  it("labels rebase, count and opening", () => {
    expect(controlledKindOf({ type: "rebase_in" })).toBe("rebase");
    expect(controlledKindOf({ type: "opening" })).toBe("opening");
    expect(controlledKindOf({ type: "adjustment", refType: "count" })).toBe(
      "count",
    );
  });
});

describe("purchase register", () => {
  it("one row per line, date order, with free qty, TP and MRP", () => {
    const rows = purchaseRegister({
      purchases: [
        {
          id: "pu2",
          purchaseNo: "P-2",
          invoiceRef: "W-99",
          supplierName: "Wholesale",
          date: "2026-12-10",
          createdAt: "2026-12-10T08:00:00Z",
          items: [
            {
              productId: "p1",
              productName: "Napa",
              unit: "box",
              qty: 2000,
              freeQty: 1000,
              factor: 100,
              unitCost: 8000,
              batchId: "b_1",
              mrp: 120,
              mrpPer: 1,
            },
          ],
        },
        {
          id: "pu1",
          purchaseNo: "P-1",
          invoiceRef: "",
          supplierName: "Rep",
          date: "2026-12-01",
          createdAt: "2026-12-01T08:00:00Z",
          status: "voided",
          items: [
            {
              productId: "p2",
              productName: "Seclo",
              unit: "strip",
              qty: 1000,
              unitCost: 500,
              batchNo: "S1",
              expiry: "2027-01-31",
            },
          ],
        },
      ],
      manufacturerOf: (id) => (id === "p1" ? "Beximco" : "Square"),
      batches: new Map([["b_1", { batchNo: "N1", expiry: "2028-02-29" }]]),
    });
    expect(rows).toEqual([
      {
        serial: 1,
        purchaseId: "pu1",
        itemIndex: 0,
        date: "2026-12-01",
        supplier: "Rep",
        invoiceRef: "",
        purchaseNo: "P-1",
        product: "Seclo",
        manufacturer: "Square",
        batchNo: "S1",
        expiry: "2027-01-31",
        unit: "strip",
        qty: 1000,
        freeQty: 0,
        factor: 1,
        tp: 500,
        mrp: 0,
        mrpPer: 0,
        voided: true,
      },
      {
        serial: 2,
        purchaseId: "pu2",
        itemIndex: 0,
        date: "2026-12-10",
        supplier: "Wholesale",
        invoiceRef: "W-99",
        purchaseNo: "P-2",
        product: "Napa",
        manufacturer: "Beximco",
        batchNo: "N1",
        expiry: "2028-02-29",
        unit: "box",
        qty: 2000,
        freeQty: 1000,
        factor: 100,
        tp: 8000,
        mrp: 120,
        mrpPer: 1,
        voided: false,
      },
    ]);
  });
});

describe("profit by company", () => {
  it("revenue, discount, cost and margin, less returns; voided sales left out", () => {
    const s1 = {
      id: "s1",
      status: "active",
      discount: 100,
      items: [
        {
          productId: "napa",
          productName: "Napa",
          qty: 10_000,
          factor: 1,
          listPrice: 120,
          unitCost: 80,
          lineTotal: 1140, // 1200 less a line discount of 60
        },
        {
          productId: "seclo",
          productName: "Seclo",
          qty: 1000,
          factor: 14,
          listPrice: 1000,
          unitCost: 700,
          lineTotal: 1000,
        },
      ],
    };
    const voided = { ...s1, id: "s9", status: "voided" };
    const company = (id: string) => (id === "napa" ? "beximco" : "square");
    const rows = profitBy({
      sales: [s1, voided],
      returns: [
        {
          kind: "sale",
          refId: "s1",
          lines: [
            { itemIndex: 1, qty: 7000, factor: 1, unitAmount: 64, amount: 448 },
          ],
        },
        {
          kind: "sale",
          refId: "s9",
          lines: [{ itemIndex: 0, qty: 1000, unitAmount: 1 }],
        },
        { kind: "purchase", refId: "x", lines: [] },
      ],
      findSale: (id) => [s1, voided].find((s) => s.id === id),
      groupOf: company,
    });
    // Bill discount 100 shared by value: napa 1140/2140 → 53, seclo 47.
    expect(rows).toEqual([
      {
        key: "beximco",
        qtyBase: 10_000,
        gross: 1200,
        discount: 113,
        revenue: 1087,
        cost: 800,
        profit: 287,
        marginBp: 2640,
      },
      {
        key: "square",
        qtyBase: 7000,
        gross: 1000,
        discount: 47,
        revenue: 505,
        cost: 350,
        profit: 155,
        marginBp: 3069,
      },
    ]);
  });
});
