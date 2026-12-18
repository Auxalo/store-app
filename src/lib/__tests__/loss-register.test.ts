import { describe, expect, it } from "vitest";
import {
  inspectionList,
  isWriteOff,
  type LossMovement,
  type LossReturn,
  lossRegister,
} from "../loss-register";

const mv = (id: string, extra: Partial<LossMovement> = {}): LossMovement => ({
  id,
  productId: "p1",
  type: "adjustment",
  qtyDelta: -10_000,
  createdAt: "2026-12-10T05:00:00.000Z",
  createdBy: "u1",
  ...extra,
});

describe("lossRegister (expired / damaged register)", () => {
  it("knows a write-off from other stock out", () => {
    expect(isWriteOff(mv("a", { type: "damage" }))).toBe(true);
    expect(isWriteOff(mv("b", { reason: "expired" }))).toBe(true);
    expect(isWriteOff(mv("c", { reason: "" }))).toBe(false);
    expect(isWriteOff(mv("d", { type: "damage", qtyDelta: 5_000 }))).toBe(
      false,
    );
    expect(
      isWriteOff(
        mv("e", { type: "correction", reason: "count", refType: "count" }),
      ),
    ).toBe(false);
    expect(isWriteOff(mv("f", { type: "sale" }))).toBe(false);
  });

  it("lists write-offs, discards and company returns with reasons and values", () => {
    const returns: LossReturn[] = [
      {
        id: "sr1",
        kind: "sale",
        returnNo: "R-1",
        restock: true,
        createdAt: "2026-12-11T05:00:00.000Z",
        createdBy: "u2",
        lines: [
          {
            productId: "p1",
            productName: "Napa",
            qty: 4_000,
            factor: 1,
            qtyBase: 4_000,
            unitAmount: 100,
            amount: 380,
            batches: [{ batchId: "b1", qty: 4_000 }],
            restock: false,
            discardReason: "blister_opened",
          },
          // Put back: not a loss.
          {
            productId: "p2",
            productName: "Seclo",
            qty: 1_000,
            unitAmount: 500,
          },
        ],
      },
      {
        id: "pr1",
        kind: "purchase",
        returnNo: "PR-1",
        settlement: "later",
        createdAt: "2026-12-12T05:00:00.000Z",
        createdBy: "u1",
        lines: [
          {
            productId: "p1",
            productName: "Napa",
            qty: 3_000,
            factor: 10,
            qtyBase: 30_000,
            unitAmount: 2_000,
            amount: 6_000,
            batchId: "b1",
            reason: "expired",
          },
        ],
      },
      // A grocery purchase return: not in the register.
      {
        id: "pr2",
        kind: "purchase",
        returnNo: "PR-2",
        settlement: "credit",
        createdAt: "2026-12-12T05:00:00.000Z",
        createdBy: "u1",
        lines: [
          {
            productId: "p9",
            productName: "Rice",
            qty: 1_000,
            unitAmount: 5_000,
          },
        ],
      },
      // Cancelled, and a settlement record: left out.
      {
        id: "pr3",
        kind: "purchase",
        returnNo: "PR-3",
        status: "voided",
        settlement: "later",
        createdAt: "2026-12-12T05:00:00.000Z",
        createdBy: "u1",
        lines: [
          {
            productId: "p1",
            productName: "Napa",
            qty: 1_000,
            unitAmount: 100,
            reason: "damaged",
          },
        ],
      },
      {
        id: "st1",
        kind: "settlement",
        returnNo: "",
        createdAt: "2026-12-13T05:00:00.000Z",
        createdBy: "u1",
        lines: [],
      },
    ];
    const rows = lossRegister({
      movements: [
        mv("m1", { type: "damage", costDelta: -2_000, batchId: "b1" }),
        mv("m2", { reason: "count", refType: "count" }),
      ],
      returns,
      batches: new Map([["b1", { batchNo: "BX1", expiry: "2026-12-31" }]]),
      productNames: new Map([["p1", "Napa"]]),
    });
    expect(
      rows.map((r) => [
        r.serial,
        r.kind,
        r.id,
        r.qtyBase,
        r.value,
        r.reason,
        r.batchNo,
      ]),
    ).toEqual([
      [1, "writeOff", "m1", 10_000, 2_000, "damaged", "BX1"],
      [2, "discard", "sr1:0", 4_000, 380, "blister_opened", "BX1"],
      [3, "companyReturn", "pr1:0", 30_000, 6_000, "expired", "BX1"],
    ]);
    expect(rows[0].productName).toBe("Napa");
    expect(rows[2]).toMatchObject({
      refId: "pr1",
      refNo: "PR-1",
      expiry: "2026-12-31",
    });
  });
});

describe("inspectionList (§12 row 104)", () => {
  it("lists expired and set-aside stock with the date it was set aside", () => {
    const rows = inspectionList({
      batches: [
        {
          id: "b1",
          productId: "p1",
          batchNo: "BX1",
          expiry: "2026-11-30",
          qty: 20_000,
          status: "active",
        },
        {
          id: "bq",
          productId: "p2",
          batchNo: "SQ9",
          expiry: "2027-01-31",
          qty: 10_000,
          status: "quarantined",
          quarantineOf: "b9",
          createdAt: "2026-12-01T04:00:00.000Z",
        },
        {
          id: "br",
          productId: "p1",
          batchNo: "R1",
          expiry: "2027-05-31",
          qty: 5_000,
          status: "recalled",
          quarantinedAt: "2026-12-05T04:00:00.000Z",
        },
        {
          id: "bok",
          productId: "p1",
          batchNo: "OK",
          expiry: "2027-05-31",
          qty: 5_000,
          status: "active",
        },
        {
          id: "b0",
          productId: "p1",
          batchNo: "Z",
          expiry: "2026-01-31",
          qty: 0,
          status: "active",
        },
        {
          id: "bm",
          productId: "p1",
          batchNo: "M",
          expiry: "2026-01-31",
          qty: 5_000,
          status: "merged",
        },
      ],
      productNames: new Map([
        ["p1", "Napa"],
        ["p2", "Seclo"],
      ]),
      today: "2026-12-18",
    });
    expect(rows.map((r) => [r.batchId, r.expired, r.quarantinedAt])).toEqual([
      ["b1", true, null],
      ["bq", false, "2026-12-01T04:00:00.000Z"],
      ["br", false, "2026-12-05T04:00:00.000Z"],
    ]);
    expect(rows[1]).toMatchObject({ productName: "Seclo", qtyBase: 10_000 });
  });
});
