"use client";

import { Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useDebounceValue } from "usehooks-ts";
import { Input } from "@/components/ui/input";
import { useList, useProductLookup } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { ShopGuesses } from "./shop-guesses";

/**
 * Finds one of the shop's own products by name, or by a scanned barcode (Enter), and hands it over.
 * For the company-return and invoice-less-return screens, which only deal in products the shop has.
 */
export function ShopProductSearch({
  onPick,
  placeholder,
  testId,
  autoFocus,
}: {
  onPick: (product: Product) => void;
  placeholder?: string;
  testId?: string;
  autoFocus?: boolean;
}) {
  const t = useTranslations("pharmacy.registers");
  const lookup = useProductLookup();
  const [query, setQuery] = useState("");
  const [q] = useDebounceValue(query.trim(), 200);
  const list = useList(
    "products",
    { q, active: "all", sort: "name" },
    { pageSize: 12, enabled: q !== "" },
  );
  const items = q !== "" ? ((list.items as Product[]) ?? []) : [];
  const pick = (product: Product) => {
    setQuery("");
    onPick(product);
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            // Inside a form, Enter in the search never saves it.
            e.preventDefault();
            const code = query.trim();
            if (!code) return;
            void lookup(code)
              .catch(() => null)
              .then((found) => {
                const product = found ?? (items.length === 1 ? items[0] : null);
                if (product) pick(product);
              });
          }}
          placeholder={placeholder ?? t("findProduct")}
          aria-label={placeholder ?? t("findProduct")}
          autoFocus={autoFocus}
          className="ps-8"
          data-testid={testId}
        />
      </div>
      {query.trim() !== "" && items.length > 0 ? (
        <ul className="flex max-h-60 flex-col overflow-y-auto rounded-lg border bg-popover">
          {items.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="w-full px-2.5 py-2 text-start text-sm hover:bg-muted"
                onClick={() => pick(p)}
                data-testid="product-search-hit"
              >
                {p.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {q !== "" && list.status === "ready" && items.length === 0 ? (
        <ShopGuesses query={q} onPick={pick} />
      ) : null}
    </div>
  );
}
