import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import type { RxRecord } from "@/db/local/types";
import { newId } from "@/lib/ids";
import { localList, localRecord } from "../local";
import { parseListParams, referenceList } from "../spec";

/**
 * The `rxRecords` list (the dispensing register's list, a sale's prescription): the plain rules,
 * and the device answering the same through its indexes. A sale's own screen gets its prescription.
 */

const rec = (saleId: string, f: Partial<RxRecord>): RxRecord => ({
  id: `${saleId}:rx`,
  storeId: "s",
  saleId,
  invoiceNo: `INV-${saleId}`,
  kinds: ["antibiotic"],
  patient: { name: "P" },
  doctor: { name: "D" },
  lines: [],
  createdBy: "u",
  createdAt: "2026-12-01T10:00:00.000Z",
  version: 1,
  ...f,
});

const docs = [
  rec("s1", {}),
  rec("s2", {
    kinds: ["narcotic"],
    createdAt: "2026-12-03T10:00:00.000Z",
    voided: true,
  }),
  rec("s3", {
    kinds: ["psychotropic", "rx"],
    createdAt: "2026-12-05T10:00:00.000Z",
  }),
];
type Doc = Record<string, unknown>;

describe("the rxRecords list", () => {
  it("filters by day, class, sale and whether its sale stands, newest first", async () => {
    const db = new StoreDB(`rx-list-${newId()}`);
    await db.rxRecords.bulkAdd(docs);
    const cases: Doc[] = [
      {},
      { from: "2026-12-02" },
      { to: "2026-12-03" },
      { kind: "narcotic" },
      { kind: "rx" },
      { saleId: "s3" },
      { status: "active" },
      { status: "voided" },
      { sort: "oldest" },
    ];
    const expected = [
      ["s3:rx", "s2:rx", "s1:rx"],
      ["s3:rx", "s2:rx"],
      ["s2:rx", "s1:rx"],
      ["s2:rx"],
      ["s3:rx"],
      ["s3:rx"],
      ["s3:rx", "s1:rx"],
      ["s2:rx"],
      ["s1:rx", "s2:rx", "s3:rx"],
    ];
    for (const [i, input] of cases.entries()) {
      const params = parseListParams("rxRecords", input);
      const reference = referenceList(
        "rxRecords",
        docs as unknown as Doc[],
        params,
        "UTC",
      ).map((d) => d.id);
      const local = (
        await localList(db, "rxRecords", params, 100, "UTC")
      ).items.map((d) => d.id);
      expect(local).toEqual(reference);
      expect(reference).toEqual(expected[i]);
    }
  });

  it("comes with its sale", async () => {
    const db = new StoreDB(`rx-sale-${newId()}`);
    await db.rxRecords.add(rec("s1", {}));
    await db.sales.add({ id: "s1", createdAt: docs[0].createdAt } as never);
    await db.sales.add({ id: "s2", createdAt: docs[0].createdAt } as never);
    expect(
      (await localRecord(db, "sales", "s1"))?.extra.rxRecords,
    ).toMatchObject([{ id: "s1:rx" }]);
    expect(
      (await localRecord(db, "sales", "s2"))?.extra.rxRecords,
    ).toBeUndefined();
  });
});
