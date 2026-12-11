import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { runCommand } from "@/commands/local/run";
import { StoreDB } from "@/db/local/db";
import type { OutboxOp } from "@/db/local/types";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { newId } from "@/lib/ids";
import type { PushRequest, PushResponse, WireChange } from "@/schemas/sync";
import { pushAll } from "../engine";
import { discardOperation } from "../resolve";
import type { SyncTransport } from "../transport";

/**
 * The sync engine with batches, against a scripted server: a refused operation takes back what it
 * did to batches, and what the server sends back of EVERY record it touched is shown (not only the
 * operation's own record).
 */

const STORE = "store-1";

async function device() {
  const db = new StoreDB(`batches-engine-${newId()}`);
  const ctx = {
    storeId: STORE,
    actorUserId: "owner-1",
    role: "owner" as const,
    deviceId: newId(),
  };
  return { db, ctx };
}

/** A server that refuses every operation, sending back the records it names. */
function refusing(docs: (op: { type: string }) => WireChange[]): SyncTransport {
  return {
    async push(request: PushRequest): Promise<PushResponse> {
      return {
        results: request.ops.map((op) => ({
          operationId: op.operationId,
          status: "rejected" as const,
          error: "NOT_ALLOWED",
          docs: docs(op),
        })),
        serverTime: new Date().toISOString(),
      } as PushResponse;
    },
    async pull() {
      throw new Error("not used");
    },
  };
}

async function medicine(d: Awaited<ReturnType<typeof device>>) {
  const id = newId();
  await runCommand(d.db, d.ctx, "product.create", {
    id,
    name: "Product B",
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    mrp: 45_500,
    mrpPer: 30,
    purchasePrice: 1_000,
    sellingPrice: 1,
    trackBatch: true,
    openingStock: 0,
    openingMovementId: newId(),
  });
  return id;
}

describe("a refused batch operation", () => {
  it("is taken back, and the server's copy of every record it touched is shown", async () => {
    const d = await device();
    const b = await medicine(d);
    await d.db.outbox.toCollection().modify({ status: "synced" });
    const purchaseId = newId();
    await runCommand(d.db, d.ctx, "purchase.create", {
      id: purchaseId,
      date: "2026-12-01",
      lines: [
        {
          productId: b,
          productName: "Product B",
          unit: "box",
          factor: 30,
          qty: 2_000,
          unitCost: 38_250,
          batchNo: "BX1",
          expiry: "2027-07-31",
        },
      ],
      paid: 10_000_000,
    });
    const batchId = batchIdFor(
      STORE,
      b,
      batchIdentity({ batchNo: "BX1", expiry: "2027-07-31" }),
    );
    expect((await d.db.batches.get(batchId))?.qty).toBe(60_000);
    const product = await d.db.products.get(b);

    // The server refuses it, and says what the product is on its side.
    const transport = refusing(() => [
      {
        collection: "products",
        doc: {
          ...(product as object),
          stock: 0,
          purchasePrice: 1_000,
          note: "from server",
          syncSeq: 5,
          version: 1,
        } as never,
      },
    ]);
    await pushAll(d.db, transport, {
      deviceId: d.ctx.deviceId,
      appVersion: "0.3.0",
    });

    const op = (await d.db.outbox.toArray()).at(-1) as OutboxOp;
    expect(op.status).toBe("failed");
    // The batch it made is gone; the product is the server's (sent back under "products", which
    // is not the operation's own collection).
    expect(await d.db.batches.get(batchId)).toBeUndefined();
    expect(
      await d.db.stockMovements.where("batchId").equals(batchId).count(),
    ).toBe(0);
    expect(await d.db.products.get(b)).toMatchObject({
      stock: 0,
      purchasePrice: 1_000,
      syncSeq: 5,
    });
    // The purchase itself (a create the server never had) is removed.
    expect(await d.db.purchases.get(purchaseId)).toBeUndefined();
  });

  it("a discarded transfer needs no fresh download: everything it did was taken back", async () => {
    const d = await device();
    const b = await medicine(d);
    await runCommand(d.db, d.ctx, "stock.opening", {
      id: newId(),
      lines: [
        {
          productId: b,
          productName: "B",
          factor: 1,
          qty: 20_000,
          batchNo: "A",
          expiry: "2027-07-31",
        },
      ],
    });
    const from = batchIdFor(
      STORE,
      b,
      batchIdentity({ batchNo: "A", expiry: "2027-07-31" }),
    );
    await d.db.outbox.toCollection().modify({ status: "synced" });
    await d.db.syncMeta.put({ key: "cursor", value: 77 });
    await runCommand(d.db, d.ctx, "batch.transfer", {
      id: newId(),
      productId: b,
      fromBatchId: from,
      toBatchId: null,
      qty: 5_000,
    });
    expect((await d.db.batches.get(from))?.qty).toBe(15_000);
    await pushAll(
      d.db,
      refusing(() => []),
      {
        deviceId: d.ctx.deviceId,
        appVersion: "0.3.0",
      },
    );
    // Refused: already taken back.
    expect((await d.db.batches.get(from))?.qty).toBe(20_000);
    const op = (await d.db.outbox.toArray()).at(-1) as OutboxOp;
    await discardOperation(d.db, op.operationId);
    expect((await d.db.syncMeta.get("cursor"))?.value).toBe(77);
    expect((await d.db.batches.get(from))?.qty).toBe(20_000);
  });
  it("an adjustment queued by an older app (no id) is taken back when discarded", async () => {
    const d = await device();
    const productId = newId();
    await runCommand(d.db, d.ctx, "product.create", {
      id: productId,
      name: "Milk",
      unit: "pcs",
      purchasePrice: 1_000,
      sellingPrice: 1_500,
      openingStock: 10_000,
      openingMovementId: newId(),
    });
    await d.db.outbox.toCollection().modify({ status: "synced" });
    await d.db.syncMeta.put({ key: "cursor", value: 500 });
    // What a 0.2.0 app wrote: a movement with a free id, and an operation about the product.
    const movementId = newId();
    await d.db.stockMovements.put({
      id: movementId,
      storeId: STORE,
      productId,
      type: "adjustment",
      qtyDelta: 5_000,
      note: "",
      actorUserId: "owner-1",
      createdAt: new Date().toISOString(),
    } as never);
    await d.db.products.update(productId, { stock: 15_000 });
    const payload = {
      productId,
      movementId,
      type: "adjustment",
      qtyDelta: 5_000,
      note: "",
    };
    await d.db.outbox.add({
      operationId: newId(),
      type: "stock.adjust",
      collection: "products",
      entityId: productId,
      entityIds: [productId],
      schemaVersion: 1,
      payload,
      actorUserId: "owner-1",
      deviceId: d.ctx.deviceId,
      createdAt: new Date().toISOString(),
      status: "failed",
      attempts: 1,
      nextAttemptAt: 0,
      lastError: "FORBIDDEN",
    });
    const op = (await d.db.outbox.toArray()).at(-1) as OutboxOp;
    await discardOperation(d.db, op.operationId);
    expect((await d.db.products.get(productId))?.stock).toBe(10_000);
    expect(await d.db.stockMovements.get(movementId)).toBeUndefined();
    // Found only by name: a fresh download still follows, as before.
    expect((await d.db.syncMeta.get("cursor"))?.value).toBe(0);
  });
});
