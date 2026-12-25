"use client";

import { ClipboardPen, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useShopCatalogIds } from "@/data/pharmacy";
import type { Product } from "@/db/local/types";
import { useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";
import type { CatalogHit } from "../catalog/search";
import { AddToShopSheet } from "./add-to-shop-sheet";
import {
  CatalogBanner,
  CatalogHitText,
  SimilarNote,
  useCatalogSearch,
} from "./catalog-ui";

/**
 * The catalog half of a pharmacy's search box (plan §8.1): below the shop's own products, a divider
 * "তালিকা থেকে — দোকানে নেই" and the catalog medicines the shop does not stock. Choosing one opens
 * quick-add (a cashier) or "add to my shop" (a manager); once saved it goes on, like a shop product
 * (into the cart, the purchase...). Before the catalog has downloaded: the banner only.
 */
export function CatalogResults({
  query,
  onAdded,
  limit = 12,
  testId = "catalog-results",
  showBanner = true,
  shortList = false,
  shopFound,
}: {
  query: string;
  onAdded: (product: Product) => void;
  limit?: number;
  testId?: string;
  /** Show the "downloading" banner here (false: the screen shows it elsewhere). */
  showBanner?: boolean;
  /** At the counter: each medicine can also go on the short list ("ঘাটতিতে যোগ"). */
  shortList?: boolean;
  /** Whether the shop's own list above found the query (null: still looking). */
  shopFound: boolean | null;
}) {
  const t = useTranslations("pharmacy.catalog");
  const { role } = useProfile();
  const exclude = useShopCatalogIds();
  const { ready, hits } = useCatalogSearch(query, {
    exclude,
    limit,
    // Wait for the shop's ids: an item the shop stocks must not flash below the divider.
    enabled: exclude !== undefined,
    shopFound,
  });
  const [picked, setPicked] = useState<CatalogHit | null>(null);
  const manager = can(role, "product.create");
  const ts = useTranslations("pharmacy.shortList");
  const openShortList = useCounterUi((s) => s.openShortList);

  // The sheet stays mounted while open, whatever the list does meanwhile.
  const sheet = (
    <AddToShopSheet
      hit={picked}
      onClose={() => setPicked(null)}
      onDone={onAdded}
    />
  );
  if (!ready) return showBanner ? <CatalogBanner className="mt-1.5" /> : null;
  if (!hits || hits.length === 0) return sheet;
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-testid={testId}>
      <p
        className="flex items-center gap-2 py-1 text-xs font-medium text-muted-foreground"
        data-testid="catalog-divider"
      >
        <span className="h-px flex-1 bg-border" aria-hidden />
        {t("divider")}
        <span className="h-px flex-1 bg-border" aria-hidden />
      </p>
      <SimilarNote hits={hits} />
      <ul className="flex flex-col gap-1.5">
        {hits.map((hit) => (
          <li key={hit.item.id} className="flex gap-1.5">
            <button
              type="button"
              onClick={() => setPicked(hit)}
              className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-dashed bg-card px-3 py-2 text-start transition-colors hover:bg-muted/50"
              data-testid="catalog-hit"
              data-catalog-id={hit.item.id}
            >
              <CatalogHitText hit={hit} />
              <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                <Plus className="size-3.5" aria-hidden />
                {manager ? t("addToShop") : t("quickAdd")}
              </span>
            </button>
            {shortList ? (
              <button
                type="button"
                onClick={() => {
                  const cart = useCart.getState();
                  openShortList({
                    name: hit.name,
                    catalogId: hit.item.id,
                    companyId: hit.item.companyId || null,
                    customerId: cart.customerId,
                    customerName: cart.customerName,
                  });
                }}
                className="flex shrink-0 items-center rounded-xl border border-dashed px-2.5 text-primary hover:bg-muted/50"
                aria-label={ts("add")}
                title={ts("add")}
                data-testid="catalog-hit-short-list"
              >
                <ClipboardPen className="size-4" aria-hidden />
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {sheet}
    </div>
  );
}

/** The "medicine list downloading" banner alone (above a list whose search is shop-only for now). */
export function CatalogDownloadBanner() {
  return <CatalogBanner />;
}
