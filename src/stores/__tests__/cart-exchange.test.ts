import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Product } from "@/db/local/types";
import { exchangeNet } from "@/lib/counter-returns";
import {
  type CartExchange,
  cartPays,
  cartTotals,
  exchangeUnderway,
  type LineAllocUpdate,
  useCart,
} from "../cart";

const product = {
  id: "g1",
  name: "Napa",
  nameBn: "",
  unit: "pcs",
  sellingPrice: 10_000,
  purchasePrice: 8_000,
  stock: 100_000,
} as Product;
const exchange: CartExchange = {
  ret: {
    id: "r1",
    saleId: "s1",
    lines: [],
    cashBack: 6_000,
    settlement: "cash",
    restock: true,
    notes: "",
  },
  newSaleId: "s2",
  invoiceNo: "INV-1",
  refund: 6_000,
};
const state = () => useCart.getState();

beforeEach(() => {
  state().setSaving(false);
  state().clear();
  useCart.setState({ held: [] });
});

describe("an exchange in the cart", () => {
  it("puts the refund toward the new sale, so only the difference is handed over", () => {
    state().addProduct(product);
    state().setExchange(exchange);
    state().setTendered(4_000);
    expect(cartPays(state())).toEqual({ tendered: 10_000, credit: 0 });
    const totals = cartTotals(state());
    expect(totals.total).toBe(10_000);
    expect(totals.due).toBe(0);
    expect(exchangeNet(exchange.refund, totals.total)).toMatchObject({
      customerPays: 4_000,
      shopPays: 0,
    });
  });

  it("leaves the rest owed when the customer hands over less", () => {
    state().addProduct(product);
    state().setExchange(exchange);
    state().setTendered(1_000);
    expect(cartTotals(state()).due).toBe(3_000);
  });

  it("is settled in cash and leaves store credit alone", () => {
    state().addProduct(product);
    state().setCustomer("c1", "Karim", 5_000);
    state().setPaymentMethod("bkash" as never);
    state().setExchange(exchange);
    expect(state().paymentMethod).toBe("cash");
    state().setPaymentMethod("bkash" as never);
    expect(state().paymentMethod).toBe("cash");
    expect(cartTotals(state()).creditUsed).toBe(0);
  });

  it("goes on hold with its cart and comes back with it, even before a new item", () => {
    state().setExchange(exchange);
    state().hold();
    expect(state().exchange ?? null).toBeNull();
    state().resume(state().held[0].id);
    expect(state().exchange?.ret.id).toBe("r1");
  });

  it("may not be dropped once its return was saved, or sent without an answer", () => {
    expect(exchangeUnderway(null)).toBe(false);
    expect(exchangeUnderway(exchange)).toBe(false);
    expect(exchangeUnderway({ ...exchange, sent: true })).toBe(true);
    expect(exchangeUnderway({ ...exchange, returned: true })).toBe(true);
  });

  it("is an ordinary sale again once taken off, or cleared", () => {
    state().addProduct(product);
    state().setExchange(exchange);
    state().setTendered(4_000);
    state().setExchange(null);
    expect(cartPays(state()).tendered).toBeNull();
    state().setExchange(exchange);
    state().clear();
    expect(state().exchange ?? null).toBeNull();
  });
});

describe("a clearance on a batch", () => {
  const give = (clearanceBp: number) => {
    const l = state().lines[0];
    const update: LineAllocUpdate = {
      key: l.key,
      allocation: {
        batches: [{ batchId: "b1", qty: 1_000 }],
        unitPrice: 10_000,
        priceRef: null,
      },
      clearanceBp,
    };
    state().applyAllocations([update]);
    return state().lines[0];
  };
  beforeEach(() => state().addProduct(product));

  it("comes onto the line by itself, and leaves with the batch", () => {
    expect(give(2_000)).toMatchObject({
      clearanceBp: 2_000,
      discountBp: 2_000,
      discountSource: "clearance",
      discount: 2_000,
    });
    const after = give(0);
    expect(after.clearanceBp).toBeUndefined();
    expect(after.discount).toBe(0);
  });

  it("never takes over a share the cashier typed", () => {
    state().setLineDiscountBp(state().lines[0].key, 500);
    expect(give(2_000)).toMatchObject({
      discountBp: 500,
      discountSource: "manual",
    });
  });
});
