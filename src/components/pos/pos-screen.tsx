"use client";

import { ShoppingCart } from "lucide-react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useMediaQuery } from "usehooks-ts";
import { lazyPart } from "@/components/shared/lazy-part";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { useClockProblem, useShopToday } from "@/hooks/use-batches";
import { useBusinessType } from "@/hooks/use-business-type";
import { useFormat } from "@/i18n/use-format";
import { refocusOnComputer } from "@/lib/focus";
import { useCart } from "@/stores/cart";
import { useCartAllocation } from "./batch-allocation";
import { CartPanel } from "./cart-panel";
import { ProductPicker } from "./product-picker";
import { ReceiptDialog } from "./receipt-dialog";
import { useCompleteSale } from "./use-complete-sale";

// The pharmacy's counter (Rx sheet, alternatives, discount rules, repeat bill): a pharmacy only.
const PharmacyCounter = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/counter/pharmacy-counter").then(
        (m) => m.PharmacyCounter,
      ),
    ),
  { ssr: false },
);
const BatchPickerDialog = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/counter/batch-ui").then(
        (m) => m.BatchPickerDialog,
      ),
    ),
  { ssr: false },
);
const ClockBanner = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/counter/batch-ui").then(
        (m) => m.ClockBanner,
      ),
    ),
  { ssr: false },
);
const CompleteQuestion = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/counter/batch-ui").then(
        (m) => m.CompleteQuestion,
      ),
    ),
  { ssr: false },
);

/**
 * The counter. Desktop: products on the left, cart on the right. Phone: products full screen with
 * a cart bar at the bottom that opens the cart as a sheet. Keyboard: "/" or F2 search, F9 or
 * Ctrl+Enter complete, F4 customer, Esc clears the search box, Alt+U switches the unit (tablet,
 * strip, box) of the line being edited, or of the newest one.
 */
/** The next unit of the line being edited (focus inside it), else of the newest line with packs. */
function cycleLevel() {
  const { lines, setLevel } = useCart.getState();
  const focused =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
          .closest<HTMLElement>("[data-line-key]")
          ?.getAttribute("data-line-key")
      : null;
  const line =
    lines.find((l) => l.key === focused && l.pack) ??
    [...lines].reverse().find((l) => l.pack);
  if (!line?.pack) return;
  const levels = line.pack.levels;
  const at = levels.findIndex((l) => l.base === (line.factor ?? 1));
  setLevel(line.key, levels[(at + 1) % levels.length].base);
}

/** The line whose batch Alt+B chooses: the one being edited, else the newest with batches. */
function batchLineKey(): string | null {
  const { lines } = useCart.getState();
  const focused =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
          .closest<HTMLElement>("[data-line-key]")
          ?.getAttribute("data-line-key")
      : null;
  const line =
    lines.find((l) => l.key === focused && l.trackBatch) ??
    [...lines].reverse().find((l) => l.trackBatch);
  return line?.key ?? null;
}

export function PosScreen() {
  const t = useTranslations();
  const f = useFormat();
  const wide = useMediaQuery("(min-width: 1024px)");
  const pharmacy = useBusinessType() === "pharmacy";
  const searchRef = useRef<HTMLInputElement>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [customerOpen, setCustomerOpen] = useState(false);
  const [receipt, setReceipt] = useState<{
    id: string;
    patientName?: string;
  } | null>(null);

  const lines = useCart((s) => s.lines);
  const heldCount = useCart((s) => s.held.length);
  const exchanging = useCart((s) => !!s.exchange);

  // The cart lives in the device database; load it once the screen opens.
  useEffect(() => {
    void useCart.persist.rehydrate();
  }, []);

  const onSold = useCallback((saleId: string, patientName?: string) => {
    setCartOpen(false);
    setReceipt({ id: saleId, patientName });
  }, []);
  const sale = useCompleteSale(onSold);
  // Batches (pharmacy): each batched line is allocated as the cart changes; none for a grocery cart.
  const batches = useCartAllocation();
  const [pickerKey, setPickerKey] = useState<string | null>(null);
  const pickerLine = lines.find((l) => l.key === pickerKey) ?? null;
  const hasBatched = lines.some((l) => l.trackBatch);
  // Ticks (at midnight) only while there is a batched line to look at.
  const today = useShopToday(pharmacy && hasBatched);
  const clock = useClockProblem(pharmacy && hasBatched);

  const closeReceipt = () => {
    setReceipt(null);
    refocusOnComputer(searchRef.current);
  };

  const opts = { enableOnFormTags: true, preventDefault: true } as const;
  useHotkeys("/, f2", () => searchRef.current?.focus(), {
    preventDefault: true,
  });
  useHotkeys("f9, ctrl+enter", () => void sale.complete(), opts);
  useHotkeys("f4", () => setCustomerOpen(true), opts);
  useHotkeys("escape", () => searchRef.current?.blur(), {
    enableOnFormTags: true,
  });
  // Only a pharmacy sells in levels. Elsewhere the keys stay free (Option+U types an umlaut on a Mac).
  useHotkeys("alt+u", () => cycleLevel(), { ...opts, enabled: pharmacy });
  useHotkeys("alt+b", () => setPickerKey(batchLineKey()), {
    ...opts,
    enabled: pharmacy,
  });

  const cartPanel = (
    <CartPanel
      sale={sale}
      onOpenCustomer={() => setCustomerOpen(true)}
      customerOpen={customerOpen}
      onCustomerOpenChange={setCustomerOpen}
      batches={batches}
      today={today}
      onChooseBatch={setPickerKey}
    />
  );

  return (
    <div
      className="mx-auto flex w-full max-w-7xl flex-col gap-3 lg:flex-row"
      data-testid="pos"
    >
      <section className="flex h-[calc(100dvh-13.5rem)] min-h-0 min-w-0 flex-1 flex-col lg:h-[calc(100dvh-8.5rem)]">
        {clock ? <ClockBanner /> : null}
        <ProductPicker searchRef={searchRef} />
        <p className="mt-2 hidden text-xs text-muted-foreground lg:block">
          {t(pharmacy ? "pos.shortcutsPharmacy" : "pos.shortcuts")}
        </p>
      </section>

      {wide ? (
        <aside className="h-[calc(100dvh-8.5rem)] w-[380px] shrink-0 rounded-xl border bg-card p-3">
          {cartPanel}
        </aside>
      ) : (
        <>
          <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 border-t bg-background p-2">
            <Button
              className="h-12 w-full justify-between text-base"
              onClick={() => setCartOpen(true)}
              disabled={lines.length === 0 && heldCount === 0 && !exchanging}
              data-testid="view-cart"
            >
              <span className="flex items-center gap-2">
                <ShoppingCart aria-hidden />
                {t("pos.viewCart")} ·{" "}
                {t("pos.items", {
                  count: lines.length,
                  n: f.integer(lines.length),
                })}
              </span>
              <span data-testid="bar-total">{f.money(sale.totals.total)}</span>
            </Button>
          </div>
          {/* repositionInputs off: the sheet's own "move above the keyboard" logic pushed the whole cart
              off the screen when a price box was tapped; the browser already scrolls the tapped box into view. */}
          <Drawer
            open={cartOpen}
            onOpenChange={setCartOpen}
            repositionInputs={false}
          >
            {/* The drawer's own limit is 80vh and a plain max-h does not beat it, so the Sell button
                was cut off on shorter phones: name the variant to replace it. */}
            <DrawerContent className="data-[vaul-drawer-direction=bottom]:max-h-[94dvh]">
              <DrawerHeader className="sr-only">
                <DrawerTitle>{t("pos.cart")}</DrawerTitle>
                <DrawerDescription>{t("pos.cart")}</DrawerDescription>
              </DrawerHeader>
              {/* data-vaul-no-drag: a finger on a box or the list must scroll or type, never drag the sheet. */}
              <div
                data-vaul-no-drag
                className="h-[calc(92dvh-2.5rem)] min-h-0 overflow-y-auto overscroll-contain p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              >
                {cartPanel}
              </div>
            </DrawerContent>
          </Drawer>
        </>
      )}

      <ReceiptDialog
        saleId={receipt?.id ?? null}
        patientName={receipt?.patientName}
        onClose={closeReceipt}
      />
      {pharmacy ? (
        <>
          <BatchPickerDialog
            line={pickerLine}
            batches={
              pickerLine ? batches?.get(pickerLine.productId) : undefined
            }
            today={today}
            onClose={() => setPickerKey(null)}
          />
          <CompleteQuestion pending={sale.pending} onAnswer={sale.answer} />
          <PharmacyCounter
            pending={sale.pending}
            onConfirmRx={sale.confirmRx}
            onCancel={() => sale.answer(false)}
          />
        </>
      ) : null}
    </div>
  );
}
