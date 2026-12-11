import { describe, expect, it } from "vitest";
import { isOwnersMove } from "../product-batches";

/** The batch dialog marks "owner only" exactly when the handlers would refuse a manager. */
describe("moving stock between batches: the owner's call", () => {
  const today = "2026-12-11";
  const expired = { expiry: "2026-11-30" };
  const earlierExpired = { expiry: "2026-10-31" };
  const later = { expiry: "2028-01-31" };

  it("expired stock into the pool is the owner's (it would be sellable)", () => {
    expect(isOwnersMove(expired, "pool", undefined, today)).toBe(true);
  });

  it("expired stock into an earlier-expired batch is not", () => {
    expect(isOwnersMove(expired, "b2", earlierExpired, today)).toBe(false);
  });

  it("stock into a later-expiring batch is", () => {
    expect(isOwnersMove({ expiry: "2027-01-31" }, "b3", later, today)).toBe(
      true,
    );
  });

  it("nothing chosen yet: nothing to ask", () => {
    expect(isOwnersMove(expired, "", undefined, today)).toBe(false);
  });
});
