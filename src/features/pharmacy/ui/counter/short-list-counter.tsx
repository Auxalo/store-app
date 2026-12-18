"use client";

import { ClipboardPen } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { useDataMode } from "@/data/mode-store";
import { shortListAdvanceForSale } from "@/data/ordering";
import { useFormat } from "@/i18n/use-format";
import { useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";

/**
 * The short list at the counter (plan §7.6, pharmacy only): "ঘাটতিতে যোগ" from the search, and the
 * advance (অগ্রিম) a customer left on a short-list item, which is their store credit: the cart shows
 * it is there for this item, the sale uses it like any store credit (`creditUsed`), and once sold
 * the rows are marked used (`advanceSaleId`).
 */

type Mode = "online" | "offline";

/** "ঘাটতিতে যোগ: “napa”": opens the short list's add dialog with what was searched for. */
export function AddToShortListButton({
  query,
  prominent = false,
}: {
  query: string;
  /** Nothing was found: the button stands out. */
  prominent?: boolean;
}) {
  const t = useTranslations("pharmacy.shortList");
  const open = useCounterUi((s) => s.openShortList);
  const text = query.trim();
  return (
    <button
      type="button"
      className={
        prominent
          ? "mt-2 flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-primary/60 p-3 text-sm font-medium text-primary hover:bg-primary/5"
          : "mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
      }
      onClick={() => {
        const cart = useCart.getState();
        open({
          name: text,
          customerId: cart.customerId,
          customerName: cart.customerName,
        });
      }}
      data-testid="add-to-short-list"
    >
      <ClipboardPen className="size-4" aria-hidden />
      {text ? t("addQuery", { q: text }) : t("add")}
    </button>
  );
}

/**
 * Under the store credit in the cart: how much of it is an advance left on the short list for an
 * item now in the cart ("এর মধ্যে ৳২০০ ঘাটতি খাতার অগ্রিম: Napa"). Nothing when there is none.
 */
export function ShortListAdvanceNote() {
  const t = useTranslations("pharmacy.shortList");
  const f = useFormat();
  const mode: Mode = useDataMode() === "online" ? "online" : "offline";
  const customerId = useCart((s) => s.customerId);
  const credit = useCart((s) => s.credit);
  const lines = useCart((s) => s.lines);
  const idsKey = useMemo(
    () => [...new Set(lines.map((l) => l.productId))].sort().join(","),
    [lines],
  );
  const [found, setFound] = useState<{
    key: string;
    amount: number;
    names: string;
  } | null>(null);
  const key = `${mode}|${customerId ?? ""}|${credit}|${idsKey}`;

  useEffect(() => {
    if (!customerId || !idsKey || credit <= 0) return;
    let cancelled = false;
    shortListAdvanceForSale(mode, {
      customerId,
      productIds: idsKey.split(","),
      total: Number.MAX_SAFE_INTEGER,
      availableCredit: credit,
    })
      .then((r) => {
        if (cancelled) return;
        setFound({
          key,
          amount: r.creditUsed,
          names: [...new Set(r.rows.map((row) => row.name))].join(", "),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key, mode, customerId, credit, idsKey]);

  if (!found || found.key !== key || found.amount <= 0) return null;
  return (
    <span
      className="mt-0.5 flex items-start gap-1.5 text-xs text-emerald-700"
      data-testid="short-list-advance-note"
    >
      <ClipboardPen className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      {t("advanceInCart", { value: f.money(found.amount), names: found.names })}
    </span>
  );
}

/**
 * After a sale to a customer that used store credit: the short-list rows whose advance it used (an
 * unused advance of theirs for a product on the bill) are marked with the sale. Best effort: the
 * money is already right (the advance was ordinary store credit); this only stops the row from
 * being offered again.
 */
export async function markShortListAdvancesUsed(
  run: (
    type: "shortList.update",
    input: { id: string; changes: { advanceSaleId: string } },
    options: { baseVersion: number },
  ) => Promise<unknown>,
  input: {
    mode: Mode;
    saleId: string;
    customerId: string | null;
    productIds: string[];
    creditUsed: number;
  },
): Promise<void> {
  if (!input.customerId || input.creditUsed <= 0) return;
  const { rows } = await shortListAdvanceForSale(input.mode, {
    customerId: input.customerId,
    productIds: input.productIds,
    total: input.creditUsed,
    availableCredit: input.creditUsed,
  });
  for (const row of rows)
    await run(
      "shortList.update",
      { id: row.id, changes: { advanceSaleId: input.saleId } },
      { baseVersion: row.version },
    ).catch(() => undefined);
}
