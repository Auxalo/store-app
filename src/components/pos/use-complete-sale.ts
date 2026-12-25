"use client";

import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { refusalCode } from "@/components/returns/void-reason";
import { useRefusalText } from "@/components/shared/refusal-text";
import { isOffline } from "@/data/errors";
import { ExchangeSaleError, useCommand, useExchange } from "@/data/hooks";
import { useDataModeStore } from "@/data/mode-store";
import { clockProblemNow, shopTodayNow } from "@/hooks/use-batches";
import { useBusinessType, useCashRounding } from "@/hooks/use-business-type";
import { useTaxConfig } from "@/hooks/use-tax";
import { type AllocationPart, MAX_LINE_ALLOCATIONS } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { divRound } from "@/lib/money";
import type { RxBlock, RxNeed } from "@/lib/rx";
import { computeTotals, priceCut } from "@/lib/sale-math";
import {
  cartPays,
  cartRounding,
  cartTotals,
  taxedLines,
  useCart,
} from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";
import { allocateNow, allocUpdateOf } from "./batch-allocation";

/** Something the cashier must answer before a pharmacy sale can go through. */
export type CompletePending =
  /** Part of a line comes from stock not entered yet: a manager must allow it. */
  | { kind: "manager" }
  /** Prices went up since the lines were added ("দাম বদলেছে"). */
  | {
      kind: "price";
      lines: Array<{ key: string; name: string; from: number; to: number }>;
    }
  /** The Rx sheet (pharmacy): a prescription to give, a reason, or a reused one to confirm. */
  | { kind: "rx"; need: RxNeed | null; problem?: string }
  /** More discount than a cashier may give: a manager's PIN ("ম্যানেজারের পিন লাগবে"). */
  | { kind: "cap"; given: number; limit: number };

/** Refusals that mean "a manager must allow this" (the device's and the server's word for it). */
const MANAGER_CODES = new Set(["NEEDS_MANAGER"]);
/** Refusals about the prescription (pharmacy): the Rx sheet opens with the reason. */
const RX_CODES = new Set(["RX_REQUIRED", "NARCOTIC_LICENCE", "RX_REUSED"]);

/**
 * A line with more batches than one sale line may carry (20), as several lines of at most 20
 * each, its discount shared out the same way. Null when the parts cannot be whole units of the
 * line's level (the sale is then refused).
 */
function splitByBatches<L extends { qty: number; discount: number }>(
  line: L,
  parts: AllocationPart[],
  factor: number,
): Array<L & { batches: AllocationPart[] }> | null {
  const chunks: AllocationPart[][] = [];
  for (let i = 0; i < parts.length; i += MAX_LINE_ALLOCATIONS)
    chunks.push(parts.slice(i, i + MAX_LINE_ALLOCATIONS));
  const sums = chunks.map((c) => c.reduce((n, p) => n + p.qty, 0));
  // A pack level is sold in whole units only.
  const step = factor > 1 ? factor * 1000 : 1;
  if (sums.some((sum) => sum % step !== 0)) return null;
  let discountLeft = line.discount;
  return chunks.map((batches, i) => {
    const qty = sums[i] / factor;
    const discount =
      i === chunks.length - 1
        ? discountLeft
        : divRound(line.discount * qty, line.qty);
    discountLeft -= discount;
    return { ...line, qty, discount, batches };
  });
}

/**
 * Turns the cart into a sale. Offline mode saves on the device and returns at once. Online mode
 * asks the server; if that fails (no internet, a timeout) the cart is kept untouched and the next
 * try reuses the same sale and operation ids, so a sale is never rung up twice. Shared by the
 * "Complete sale" button and its shortcut.
 */
export function useCompleteSale(
  onSold: (saleId: string, patientName?: string) => void,
) {
  const t = useTranslations();
  const run = useCommand();
  const runExchange = useExchange();
  const refusal = useRefusalText();
  const cart = useCart();
  const saving = cart.saving;
  const { role } = useProfile();
  const pharmacy = useBusinessType() === "pharmacy";
  const pharmacyRef = useRef(pharmacy);
  pharmacyRef.current = pharmacy;
  // What the sheet was about (pharmacy). What the cashier last confirmed in it is kept with the
  // cart (useCart rxConfirmed), so a manager's PIN switch, which remounts the counter, does not ask
  // again; a new sale (clear) forgets it.
  const lastNeed = useRef<RxNeed | null>(null);
  // Read when Complete is pressed (a manager who just took over counts at once).
  const roleRef = useRef(role);
  roleRef.current = role;
  const [pending, setPending] = useState<CompletePending | null>(null);
  // Working out batches before the sale is sent (it may ask the server).
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);

  // How the shop rounds a bill: euro shops to 0 or 5 cents, a pharmacy to the whole taka without
  // going above MRP, a taka grocery not at all. The rounding is saved on the sale.
  const rounding = useCashRounding();
  // The shop's tax: each line is sold with its product's tax, saved on the sale.
  const tax = useTaxConfig();
  const totals = cartTotals(cart, rounding, tax);
  const needsCustomer = totals.due > 0 && !cart.customerId;
  // A discount bigger than the goods would be quietly cut down to the total: say so, don't sell.
  const discountTooBig = cart.discount > totals.subtotal;
  // A line that may not be sold (expired only) stops the sale; it says why under the line.
  const blocked = cart.lines.some((l) => l.alloc?.blocked);
  const canComplete =
    cart.lines.length > 0 &&
    !needsCustomer &&
    !discountTooBig &&
    !saving &&
    !blocked &&
    !checking;

  /**
   * Batches (pharmacy): the lines of products that keep batches are allocated again now, with
   * today's date in the shop, from the stock as it is this moment. Returns false (and says why)
   * when the sale cannot go on as it is.
   */
  const checkBatches = useCallback(async (): Promise<boolean> => {
    const state = useCart.getState();
    if (!state.lines.some((l) => l.trackBatch)) return true;
    // A wrong phone clock could sell expired medicine: no batch sales until it is fixed.
    if (clockProblemNow()) {
      toast.error(t("pharmacy.pos.clockProblem"));
      return false;
    }
    setChecking(true);
    try {
      const { results } = await allocateNow(
        state.lines,
        useDataModeStore.getState().mode === "online" ? "online" : "offline",
        shopTodayNow(),
        can(roleRef.current, "stock.adjust"),
      );
      state.applyAllocations(results.map(allocUpdateOf));
      if (results.some((r) => r.allocation.blocked)) {
        toast.error(t("pharmacy.pos.blockedSale"));
        return false;
      }
      if (results.some((r) => r.allocation.needsManager)) {
        setPending({ kind: "manager" });
        return false;
      }
      const up = useCart
        .getState()
        .lines.filter(
          (l) => l.priceUp !== undefined && l.priceUp > l.listPrice,
        );
      if (up.length > 0) {
        setPending({
          kind: "price",
          lines: up.map((l) => ({
            key: l.key,
            name: l.productName,
            from: l.listPrice,
            to: l.priceUp as number,
          })),
        });
        return false;
      }
      return true;
    } catch (error) {
      toast.error(
        isOffline(error)
          ? t("common.noInternetSaving")
          : t("common.somethingWrong"),
      );
      return false;
    } finally {
      setChecking(false);
    }
  }, [t]);

  const complete = useCallback(async () => {
    // Read from the store, not from this render: a second press in the same moment (a double tap,
    // the shortcut held down) must see that a sale is already on its way.
    const first = useCart.getState();
    if (first.lines.length === 0 || first.saving || checkingRef.current) return;
    // Only a cart with batched lines waits here; a grocery sale goes straight on, as before.
    if (first.lines.some((l) => l.trackBatch)) {
      checkingRef.current = true;
      try {
        if (!(await checkBatches())) return;
      } finally {
        checkingRef.current = false;
      }
    }
    // A pharmacy's own questions: the Rx sheet, then the cashier's discount cap. Its code loads
    // only here, for a pharmacy; a grocery sale never reaches it.
    let rx: RxBlock | undefined;
    if (pharmacyRef.current) {
      if (checkingRef.current) return;
      checkingRef.current = true;
      setChecking(true);
      try {
        const { pharmacyCompleteCheck } = await import(
          "@/features/pharmacy/ui/counter/complete-check"
        );
        const now = useCart.getState();
        const check = await pharmacyCompleteCheck({
          lines: now.lines,
          rx: now.rx,
          billDiscount: now.discount,
          role: roleRef.current,
          mode:
            useDataModeStore.getState().mode === "online"
              ? "online"
              : "offline",
          customerBp: useCounterUi.getState().customerBp,
          confirmed: now.rxConfirmed ?? null,
        });
        if (!check.ok) {
          if (check.pending.kind === "rx")
            lastNeed.current = check.pending.need;
          setPending(check.pending);
          return;
        }
        rx = check.rx;
      } catch {
        toast.error(t("common.somethingWrong"));
        return;
      } finally {
        checkingRef.current = false;
        setChecking(false);
      }
    }
    const state = useCart.getState();
    if (state.lines.length === 0 || state.saving) return;
    const { credit, tendered } = cartPays(state);
    const exchange = state.exchange ?? null;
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
      tendered ?? Number.MAX_SAFE_INTEGER,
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
    const priced = taxed.map(
      ({
        key: _key,
        stock: _stock,
        taxId: _tax,
        categoryId: _cat,
        // What the cart keeps for itself (levels, the discount share, the batch it was pinned to
        // and what its allocation said): not part of the sale.
        pack: _pack,
        discountBp: _bp,
        discountSource: _source,
        maxDiscountBp: _max,
        trackBatch: _track,
        pinnedBatchId: _pin,
        alloc: _alloc,
        priceUp: _up,
        batches,
        // Said with the sale only when the line really has a discount to put down to it.
        clearanceBp,
        ...rest
      }) => {
        const lowered = priceCut(rest);
        const line =
          clearanceBp && rest.discount + lowered > 0
            ? { ...rest, clearanceBp }
            : rest;
        const sold = batches?.length ? { ...line, batches } : line;
        if (lowered === 0) return sold;
        cut += lowered;
        return { ...sold, unitPrice: line.listPrice };
      },
    );
    // A line from more than 20 batches goes as several lines (rare: a big loose quantity).
    const lines: typeof priced = [];
    for (const line of priced) {
      const parts = (line as { batches?: AllocationPart[] }).batches;
      if (!parts || parts.length <= MAX_LINE_ALLOCATIONS) {
        lines.push(line);
        continue;
      }
      const split = splitByBatches(line, parts, line.factor ?? 1);
      if (!split) {
        toast.error(refusal(new Error("CONFLICT:TOO_MANY_BATCHES")));
        return;
      }
      lines.push(...split);
    }

    const input = {
      customerId: state.customerId,
      customerName: state.customerName,
      lines,
      discount: state.discount + cut,
      // "Exactly the total" means what is left after store credit has paid its part.
      tendered: tendered ?? total - creditUsed,
      creditUsed,
      // Handed over beyond the bill, kept on the customer's account instead of given back.
      toAccount:
        state.keepExtra && state.customerId && tendered !== null && !exchange
          ? Math.max(0, tendered - (total - creditUsed))
          : 0,
      paymentMethod: state.paymentMethod,
      notes: state.notes,
      rounding: roundedBy,
      taxInclusive: tax.inclusive,
      // The prescription the counter captured (pharmacy); none for a grocery sale.
      ...(rx ? { rx } : {}),
    };
    // Same cart as the last try: same ids. A changed cart is a different sale: new ids.
    const fingerprint = JSON.stringify(input);
    const attempt =
      state.attempt?.fingerprint === fingerprint
        ? state.attempt
        : {
            // The return of an exchange names its sale, so that sale keeps its id.
            saleId: exchange?.newSaleId ?? newId(),
            operationId: newId(),
            fingerprint,
          };
    state.setAttempt(attempt);
    // Online the return may be saved without us hearing of it (the connection drops, the page is
    // closed): remembered with the cart, so taking the exchange off cancels that return too.
    const sending =
      !!exchange &&
      !exchange.returned &&
      !exchange.sent &&
      useDataModeStore.getState().mode === "online";
    if (exchange && sending) state.setExchange({ ...exchange, sent: true });

    state.setSaving(true);
    try {
      if (exchange && !exchange.returned)
        await runExchange(exchange.ret, { id: attempt.saleId, ...input });
      else
        await run(
          "sale.create",
          {
            id: attempt.saleId,
            ...input,
            ...(exchange ? { exchangeOf: exchange.ret.id } : {}),
          },
          { operationId: attempt.operationId },
        );
      state.setSaving(false);
      state.clear();
      // A pharmacy customer's short-list advance (অগ্রিম) is store credit: once a sale used it for
      // the item, the row is marked so it is not offered again. Best effort, after the sale.
      if (pharmacyRef.current && input.customerId && creditUsed > 0) {
        const productIds = [...new Set(lines.map((l) => l.productId))];
        const mode =
          useDataModeStore.getState().mode === "online" ? "online" : "offline";
        void import("@/features/pharmacy/ui/counter/short-list-counter")
          .then((m) =>
            m.markShortListAdvancesUsed(run, {
              mode,
              saleId: attempt.saleId,
              customerId: input.customerId,
              productIds,
              creditUsed,
            }),
          )
          .catch(() => undefined);
      }
      // The receipt of this sale prints the patient's name just typed (pharmacy), whoever sold it.
      onSold(attempt.saleId, rx?.patient?.name?.trim() || undefined);
    } catch (thrown) {
      let error = thrown;
      // Online, the goods came back but the new sale did not go: only the sale is sent next time.
      if (thrown instanceof ExchangeSaleError && exchange) {
        error = thrown.cause;
        state.setSaving(false);
        state.setExchange({ ...exchange, returned: true });
      } else if (exchange && sending && !isOffline(thrown)) {
        // The server answered, and refused the return: it was not saved.
        state.setSaving(false);
        state.setExchange(exchange);
      }
      // Stock not entered yet that only a manager may sell: offer the switch, not an error.
      const code = refusalCode(error);
      if (MANAGER_CODES.has(code)) setPending({ kind: "manager" });
      // Above the cashier's cap (the device's or the server's word): the manager's PIN.
      else if (code === "DISCOUNT_CAP")
        setPending({ kind: "cap", given: 0, limit: 0 });
      // The prescription is missing, reused or the licence is not there: the sheet says why.
      else if (RX_CODES.has(code))
        setPending({ kind: "rx", need: lastNeed.current, problem: code });
      else toast.error(refusal(error));
    } finally {
      state.setSaving(false);
    }
  }, [run, runExchange, onSold, rounding, tax, refusal, checkBatches, t]);

  /** The cashier answered: higher prices accepted (the sale then goes on), or the question closed. */
  const answer = useCallback(
    (accept: boolean) => {
      const current = pending;
      setPending(null);
      if (accept && current?.kind === "price") {
        useCart.getState().acceptPrices(current.lines.map((l) => l.key));
        void complete();
      }
    },
    [pending, complete],
  );

  /**
   * The cashier confirmed the Rx sheet (pharmacy): `key` says what was confirmed (see
   * complete-check rxConfirmKey), and the sale goes on.
   */
  const confirmRx = useCallback(
    (key: string) => {
      useCart.getState().setRxConfirmed(key);
      setPending(null);
      void complete();
    },
    [complete],
  );

  return {
    complete,
    confirmRx,
    canComplete,
    saving: saving || checking,
    needsCustomer,
    discountTooBig,
    totals,
    pending,
    answer,
  };
}
