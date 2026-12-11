import { describe, expect, it } from "vitest";
import { adjustableStock, adjustDelta } from "../stock-adjust-dialog";

/**
 * "Adjust stock" on a medicine kept in batches changes only its stock without a batch: its batches
 * are changed from the batches card, so a removal here never leaves them selling tablets that are
 * gone. A grocery product is adjusted exactly as before.
 */
describe("adjusting stock by hand", () => {
  const medicine = { id: "m", stock: 330_000, trackBatch: true };
  const inBatch = [{ productId: "m", qty: 330_000 }];

  it("a medicine with everything in a batch has nothing to remove here", () => {
    const onHand = adjustableStock(medicine, inBatch);
    expect(onHand).toBe(0);
    expect(adjustDelta("remove", 30_000, onHand as number).belowZero).toBe(
      true,
    );
    // "Set to 300" sets the stock without a batch, not the whole product.
    expect(adjustDelta("set", 300_000, onHand as number).delta).toBe(300_000);
  });

  it("waits for the batches before it allows anything", () => {
    expect(adjustableStock(medicine, undefined)).toBeNull();
  });

  it("a grocery product: its whole stock, as before", () => {
    const milk = { id: "g", stock: 43_000 };
    expect(adjustableStock(milk, undefined)).toBe(43_000);
    expect(adjustDelta("set", 50_000, 43_000)).toEqual({
      delta: 7_000,
      resulting: 50_000,
      belowZero: false,
    });
  });
});
