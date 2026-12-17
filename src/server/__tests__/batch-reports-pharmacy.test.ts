import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { serverBatchReports } from "../batch-reports";

/**
 * The online stock reports of a pharmacy that has medicines but no batch yet (a cashier
 * quick-added one at the counter and sold it; nothing bought or counted): the dashboard's
 * "opening stock still to enter" card must show online as it does on the device. Found by the
 * pharmacy-catalog e2e spec in online mode.
 */

let mongo: TestMongo;

beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

async function shopWithUncountedMedicine(flags: Record<string, boolean>) {
  const storeId = await mongo.seedStore();
  await mongo.db
    .collection("stores")
    .updateOne({ _id: storeId as never }, { $set: flags });
  await mongo.db.collection("products").insertOne({
    _id: `${storeId}-p1` as never,
    storeId,
    name: "Seclo 20 Cap",
    nameBn: "",
    stock: -10_000,
    purchasePrice: 0,
    mrp: 70,
    mrpPer: 10,
    trackBatch: true,
    stockStatus: "uncounted",
    deletedAt: null,
  });
  return storeId;
}

describe("pharmacy stock reports online", () => {
  it("count an uncounted medicine of a pharmacy that has no batch yet", async () => {
    const storeId = await shopWithUncountedMedicine({ hasPharmacyData: true });
    const reports = await serverBatchReports(mongo.db, {
      storeId,
      canSeeCost: true,
    });
    expect(reports.problems.uncounted).toBe(1);
  });

  it("stay empty (one read) for a shop with neither batches nor medicines", async () => {
    const storeId = await mongo.seedStore();
    const reports = await serverBatchReports(mongo.db, {
      storeId,
      canSeeCost: true,
    });
    expect(reports.problems.uncounted).toBe(0);
    expect(reports.exceptions).toEqual([]);
  });
});
