"use client";

import { useTranslations } from "next-intl";
import type { Product } from "@/db/local/types";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { defaultLevelFactor, levelOfFactor, listPriceFor } from "@/lib/packs";
import { useShopGuesses } from "../catalog/use-shop-guesses";

/**
 * "Did you mean": the shop's own medicines a misspelt or Bangla search probably means ("seklo" →
 * the Seclo on the shelf). For a screen whose own list found nothing; shows nothing when there is
 * no guess. Only ever chosen by hand: Enter never takes one.
 */
export function ShopGuesses({
  query,
  onPick,
}: {
  query: string;
  onPick: (product: Product) => void;
}) {
  const t = useTranslations("pharmacy.catalog");
  const f = useFormat();
  const packQty = usePackQty();
  const { name: unitName } = useUnits();
  const guesses = useShopGuesses(query);
  if (!guesses?.length) return null;
  return (
    <div className="flex flex-col gap-1.5" data-testid="shop-guesses">
      <p className="text-sm font-medium">{t("didYouMean")}</p>
      <ul className="flex flex-col gap-1.5">
        {guesses.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              onClick={() => onPick(p)}
              className="flex min-h-14 w-full items-center gap-3 rounded-xl border bg-card px-3 py-2 text-start transition-colors hover:bg-muted/50"
              data-testid="shop-guess"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{p.name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {packQty(p.stock, p)}
                </span>
              </span>
              <span className="shrink-0 font-semibold">
                {f.money(listPriceFor(p, defaultLevelFactor(p)))}
                {/* The price of the unit the counter adds: a strip, for one sold in strips. */}
                <span className="block text-end text-xs font-normal text-muted-foreground">
                  /{" "}
                  {unitName(
                    levelOfFactor(p, defaultLevelFactor(p))?.unit ?? p.unit,
                  )}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
