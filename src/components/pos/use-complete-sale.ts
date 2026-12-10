"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { toast } from "sonner";
import { isOffline } from "@/data/errors";
import { useCommand } from "@/data/hooks";
import { useCashRounding } from "@/hooks/use-business-type";
import { useTaxConfig } from "@/hooks/use-tax";
import { newId } from "@/lib/ids";
import { computeTotals, priceCut } from "@/lib/sale-math";
import { cartRounding, cartTotals, taxedLines, useCart } from "@/stores/cart";

/**
 * Turns the cart into a sale. Offline mode saves on the device and returns at once. Online mode
 * asks the server; if that fails (no internet, a timeout) the cart is kept untouched and the next
 * try reuses the same sale and operation ids, so a sale is never rung up twice. Shared by the
 * "Complete sale" button and its shortcut.
 */
export function useCompleteSale(onSold: (saleId: string) => void) {
  const t = useTranslations();
  const run = useCommand();
  const cart = useCart();
  const saving = cart.saving;

  // How the shop rounds a bill: euro shops to 0 or 5 cents, a pharmacy to the whole taka without
  // going above MRP, a taka grocery not at all. The rounding is saved on the sale.
  const rounding = useCashRounding();
  // The shop's tax: each line is sold with its product's tax, saved on the sale.
  const tax = useTaxConfig();
  const totals = cartTotals(cart, rounding, tax);
  const needsCustomer = totals.due > 0 && !cart.customerId;
  // A discount bigger than the goods would be quietly cut down to the total: say so, don't sell.
  const discountTooBig = cart.discount > totals.subtotal;
  const canComplete =
    cart.lines.length > 0 && !needsCustomer && !discountTooBig && !saving;

  const complete = useCallback(async () => {
    const state = useCart.getState();
    // Read from the store, not from this render: a second press in the same moment (a double tap,
    // the shortcut held down) must see that a sale is already on its way.
    if (state.lines.length === 0 || state.saving) return;
    const credit = state.customerId && state.useCredit ? state.credit : 0;
    const taxed = taxedLines(state.lines, tax);
    const roundedBy = cartRounding(
      taxed,
      state.discount,
      rounding,
      tax.inclusive,
    );
    const { total, due, creditUsed } = computeTotals(
      taxed,
      state.discount,
      state.tendered ?? Number.MAX_SAFE_INTEGER,
      credit,
      roundedBy,
      tax.inclusive,
    );
    if (due > 0 && !state.customerId) return;
    if (state.discount > cartTotals(state, 0, tax).subtotal) return;

    // A lowered price goes on the invoice as the item at its list price, with the cut added to the
    // discount (so many items add up to one discount). The total is the same either way; a raised
    // price stays as the price.
    let cut = 0;
    const lines = taxed.map(
      ({
        key: _key,
        stock: _stock,
        taxId: _tax,
        categoryId: _cat,
        // What the cart keeps for itself (levels, the discount share): not part of the sale.
        pack: _pack,
        discountBp: _bp,
        discountSource: _source,
        maxDiscountBp: _max,
        ...line
      }) => {
        const lowered = priceCut(line);
        if (lowered === 0) return line;
        cut += lowered;
        return { ...line, unitPrice: line.listPrice };
      },
    );

    const input = {
      customerId: state.customerId,
      customerName: state.customerName,
      lines,
      discount: state.discount + cut,
      // "Exactly the total" means what is left after store credit has paid its part.
      tendered: state.tendered ?? total - creditUsed,
      creditUsed,
      // Handed over beyond the bill, kept on the customer's account instead of given back.
      toAccount:
        state.keepExtra && state.customerId && state.tendered !== null
          ? Math.max(0, state.tendered - (total - creditUsed))
          : 0,
      paymentMethod: state.paymentMethod,
      notes: state.notes,
      rounding: roundedBy,
      taxInclusive: tax.inclusive,
    };
    // Same cart as the last try: same ids. A changed cart is a different sale: new ids.
    const fingerprint = JSON.stringify(input);
    const attempt =
      state.attempt?.fingerprint === fingerprint
        ? state.attempt
        : { saleId: newId(), operationId: newId(), fingerprint };
    state.setAttempt(attempt);

    state.setSaving(true);
    try {
      await run(
        "sale.create",
        { id: attempt.saleId, ...input },
        { operationId: attempt.operationId },
      );
      state.setSaving(false);
      state.clear();
      onSold(attempt.saleId);
    } catch (error) {
      toast.error(
        isOffline(error)
          ? t("common.noInternetSaving")
          : t("common.somethingWrong"),
      );
    } finally {
      state.setSaving(false);
    }
  }, [run, onSold, t, rounding, tax]);

  return {
    complete,
    canComplete,
    saving,
    needsCustomer,
    discountTooBig,
    totals,
  };
}
