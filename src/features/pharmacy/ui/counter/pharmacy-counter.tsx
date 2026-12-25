"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { toast } from "sonner";
import type { CompletePending } from "@/components/pos/use-complete-sale";
import { useRecord } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import { loadProductsOf } from "@/hooks/use-batches";
import { usePharmacyPolicy } from "@/hooks/use-business-type";
import { defaultDiscountBp } from "@/lib/business-type";
import { customerBpOf, lineDefaultBp } from "@/lib/discount-cap";
import { type LineShare, useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";
import { useExchangeRequest } from "@/stores/exchange";
import { type RepeatRequest, useRepeatBill } from "@/stores/repeat-bill";
import { ShortListAddDialog } from "../short-list-add";
import { AlternativesSheet } from "./alternatives-sheet";
import { loadCartMedicines } from "./medicines";
import { RxSheet } from "./rx-sheet";

/** The line Alt+A is about: the one being edited, else the newest. */
function focusedLineKey(): string | null {
  const { lines } = useCart.getState();
  const focused =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
          .closest<HTMLElement>("[data-line-key]")
          ?.getAttribute("data-line-key")
      : null;
  return (lines.find((l) => l.key === focused) ?? lines.at(-1))?.key ?? null;
}

/**
 * The pharmacy's part of the counter (loaded only for a pharmacy): it learns what the cart's
 * medicines are (class, company, course), keeps each line's default discount as the shop's rules
 * and the customer's own discount say, takes a "আগের মতো দিন" request, and holds the Rx sheet (F8,
 * and at Complete) the alternatives sheet (Alt+A) and "ঘাটতিতে যোগ" (add to the short list).
 */
export function PharmacyCounter({
  pending,
  onConfirmRx,
  onCancel,
}: {
  pending: CompletePending | null;
  onConfirmRx: (key: string) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("pharmacy.counter");
  const mode = useDataMode() === "online" ? "online" : "offline";
  const lines = useCart((s) => s.lines);
  const customerId = useCart((s) => s.customerId);
  const policy = usePharmacyPolicy();
  const medicines = useCounterUi((s) => s.medicines);
  const setMedicines = useCounterUi((s) => s.setMedicines);
  const customerBp = useCounterUi((s) => s.customerBp);
  const setCustomerBp = useCounterUi((s) => s.setCustomerBp);
  const rxOpen = useCounterUi((s) => s.rxOpen);
  const closeRx = useCounterUi((s) => s.closeRx);
  const openRx = useCounterUi((s) => s.openRx);
  const openAlt = useCounterUi((s) => s.openAlt);
  const shortListFor = useCounterUi((s) => s.shortListFor);
  const closeShortList = useCounterUi((s) => s.closeShortList);

  // The cart's medicines, read again when its products change.
  const idsKey = useMemo(
    () => [...new Set(lines.map((l) => l.productId))].sort().join(","),
    [lines],
  );
  useEffect(() => {
    const ids = idsKey ? idsKey.split(",") : [];
    let cancelled = false;
    loadCartMedicines(ids, mode)
      .then((m) => !cancelled && setMedicines(m))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [idsKey, mode, setMedicines]);

  // The customer's own discount (set by an owner or manager on the customer's page).
  const buyer = useRecord("customers", customerId);
  const ownBp = customerBpOf(
    (buyer.record as { discountBp?: number } | undefined)?.discountBp,
  );
  useEffect(() => {
    setCustomerBp(customerId ? ownBp : null);
  }, [customerId, ownBp, setCustomerBp]);

  // Lines not discounted by hand follow the rules: the customer's share, else the shop's default,
  // each within the product's and its company's caps; or a higher clearance on their batches.
  useEffect(() => {
    const shares: LineShare[] = [];
    for (const l of lines) {
      if (l.discountSource === "manual") continue;
      const product = {
        maxDiscountBp: l.maxDiscountBp,
        companyId: medicines.get(l.productId)?.companyId,
      };
      const rule = lineDefaultBp(policy, product, customerBp);
      // A manager's clearance on its batches is given when it is the better one.
      const clearance = l.clearanceBp ?? 0;
      const want =
        clearance > rule.bp
          ? { bp: clearance, source: "clearance" as const }
          : rule;
      if (
        (l.discountBp ?? 0) !== want.bp ||
        (l.discountSource ?? "default") !== want.source
      )
        shares.push({ key: l.key, bp: want.bp, source: want.source });
    }
    if (shares.length > 0) useCart.getState().setLineShares(shares);
  }, [lines, medicines, policy, customerBp]);

  // "আগের মতো দিন", or goods coming back in exchange: once the cart has loaded from the device.
  useEffect(() => {
    const go = () => {
      const swap = useExchangeRequest.getState().take();
      if (swap) {
        const cart = useCart.getState();
        cart.hold();
        if (swap.customerId)
          cart.setCustomer(swap.customerId, swap.customerName);
        cart.setExchange(swap.exchange);
      }
      const request = useRepeatBill.getState().take();
      if (request)
        void repeat(request, mode, policy, {
          done: (invoice) => t("repeated", { invoice }),
          skipped: (names) => t("repeatSkipped", { names }),
          failed: () => t("repeatFailed"),
        });
    };
    if (useCart.persist.hasHydrated()) go();
    return useCart.persist.onFinishHydration(go);
  }, [mode, policy, t]);

  useHotkeys("f8", () => openRx(), {
    enableOnFormTags: true,
    preventDefault: true,
  });
  useHotkeys(
    "alt+a",
    () => {
      const key = focusedLineKey();
      if (key) openAlt(key);
    },
    { enableOnFormTags: true, preventDefault: true },
  );

  const completing = pending?.kind === "rx";
  return (
    <>
      <RxSheet
        open={completing || rxOpen}
        completing={completing}
        need={completing ? pending.need : null}
        problemCode={completing ? pending.problem : undefined}
        onClose={() => (completing ? onCancel() : closeRx())}
        onConfirm={(key) => {
          closeRx();
          if (completing) onConfirmRx(key);
        }}
      />
      <AlternativesSheet />
      <ShortListAddDialog prefill={shortListFor} onClose={closeShortList} />
    </>
  );
}

/** Puts a repeated bill in the cart: the current cart goes on hold, prices and batches are new. */
async function repeat(
  request: RepeatRequest,
  mode: "online" | "offline",
  policy: ReturnType<typeof usePharmacyPolicy>,
  say: {
    done: (invoice: string) => string;
    skipped: (names: string) => string;
    failed: () => string;
  },
) {
  const cart = useCart.getState();
  if (cart.lines.length > 0) cart.hold();
  try {
    const products = await loadProductsOf(
      [...new Set(request.lines.map((l) => l.productId))],
      mode,
    );
    const now = useCart.getState();
    if (request.customerId)
      now.setCustomer(request.customerId, request.customerName);
    const missing = [...request.skipped];
    for (const line of request.lines) {
      const product = products.get(line.productId);
      if (!product) continue;
      now.addProduct(product, line.qty, {
        factor: line.factor,
        discountBp: defaultDiscountBp(policy, product),
      });
    }
    toast.success(say.done(request.invoiceNo));
    if (missing.length > 0) toast.warning(say.skipped(missing.join(", ")));
  } catch {
    toast.error(say.failed());
  }
}
