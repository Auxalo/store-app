import { describe, expect, it } from "vitest";
import { receiptExchangeLines, receiptExchangeOf } from "../receipt";

const words = {
  returned: "Returned (R-1)",
  paid: "Paid",
  given: "Given back",
  credited: "To the account",
};
const lines = (refund: number, paid: number) =>
  receiptExchangeLines({ returnNo: "R-1", refund, paid }, words, String);

describe("an exchange on the receipt (plan §8.7)", () => {
  it("says what came back and the one difference the customer paid", () => {
    expect(lines(6_000, 15_000)).toEqual([
      "Returned (R-1): − 6000",
      "Paid: 9000",
    ]);
  });

  it("says what the shop gave back when the goods were worth more", () => {
    expect(lines(6_000, 4_000)).toEqual([
      "Returned (R-1): − 6000",
      "Given back: 2000",
    ]);
  });

  it("goods first bought partly with store credit: only what paid toward the sale counts", () => {
    // ৳100 sold, ৳40 of it store credit; all of it back for ৳150 of goods: ৳90 is handed over.
    const exchange = receiptExchangeOf(
      { returnNo: "R-1", total: 10_000, cashBack: 6_000, credited: 4_000 },
      15_000,
    );
    expect(receiptExchangeLines(exchange, words, String)).toEqual([
      "Returned (R-1): − 6000",
      "To the account: 4000",
      "Paid: 9000",
    ]);
    // All paid in money: nothing about the account.
    expect(
      receiptExchangeOf({ returnNo: "R-1", total: 6_000 }, 15_000),
    ).toEqual({ returnNo: "R-1", refund: 6_000, paid: 15_000 });
  });

  it("an even exchange changes no money", () => {
    expect(lines(6_000, 6_000)[1]).toBe("Paid: 0");
  });
});
