"use client";

import { CheckCircle2, Link2, Loader2, PackageCheck } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/shared/empty-state";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCommand } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import type { Product } from "@/db/local/types";
import { loadProductsOf } from "@/hooks/use-batches";
import { useFormat } from "@/i18n/use-format";
import {
  approveReview,
  type CatalogReviewKind,
  type CatalogReviewRow,
} from "@/lib/catalog-review";
import { useCatalogReview } from "@/reports/use-pharmacy-info";
import type { CatalogHit } from "../catalog/search";
import { CustomBadge } from "./catalog-ui";
import { LinkDialog } from "./link-dialog";
import { RebaseDialog } from "./rebase-dialog";

const PAGE = 50;

/**
 * "যাচাই বাকি ওষুধ" (plan §10, §11 "Unregistered medicines"): medicines not in the catalog and ones
 * a cashier quick-added. Each is linked to a catalog medicine, or approved as it is; nothing here
 * blocks a sale. Both are ordinary `medicine.update` edits, so they work offline.
 */
export function CatalogReviewScreen() {
  const t = useTranslations("pharmacy.review");
  const f = useFormat();
  const mode = useDataMode() === "online" ? "online" : "offline";
  const run = useCommand();
  const refusal = useRefusalText();
  const rows = useCatalogReview();
  const [kind, setKind] = useState<CatalogReviewKind | "all">("all");
  const [shown, setShown] = useState(PAGE);
  const [busy, setBusy] = useState<string | null>(null);
  const [linking, setLinking] = useState<Product | null>(null);
  const [rebasing, setRebasing] = useState<{
    product: Product;
    hit: CatalogHit;
  } | null>(null);

  /** Does something with the product as it is now (the list itself holds only a few fields). */
  async function withProduct(
    row: CatalogReviewRow,
    act: (product: Product) => Promise<void> | void,
  ) {
    setBusy(row.productId);
    try {
      const product = (await loadProductsOf([row.productId], mode)).get(
        row.productId,
      );
      if (product) await act(product);
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(null);
    }
  }

  const approve = (row: CatalogReviewRow) =>
    withProduct(row, async (product) => {
      await run(
        "medicine.update",
        { id: product.id, pharmacy: approveReview(row) },
        { baseVersion: product.version },
      );
      toast.success(t("approved"));
    });

  const count = (k: CatalogReviewKind) =>
    rows?.filter((r) => r.kinds.includes(k)).length ?? 0;
  const list =
    kind === "all" ? rows : rows?.filter((r) => r.kinds.includes(kind));

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>
      {!rows || !list ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-20 w-full" />
          ))}
        </div>
      ) : (
        <>
          <Tabs
            value={kind}
            onValueChange={(v) => {
              setKind(v as CatalogReviewKind | "all");
              setShown(PAGE);
            }}
          >
            <TabsList>
              <TabsTrigger value="all">
                {t("all")} ({f.integer(rows.length)})
              </TabsTrigger>
              <TabsTrigger value="custom" data-testid="review-tab-custom">
                {t("custom")} ({f.integer(count("custom"))})
              </TabsTrigger>
              <TabsTrigger value="quickAdd" data-testid="review-tab-quickAdd">
                {t("quickAdd")} ({f.integer(count("quickAdd"))})
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {list.length === 0 ? (
            <EmptyState
              icon={PackageCheck}
              title={t("empty")}
              hint={t("emptyHint")}
              testId="review-empty"
            />
          ) : (
            <ul className="flex flex-col gap-2" data-testid="review-list">
              {list.slice(0, shown).map((row) => (
                <li
                  key={row.productId}
                  className="flex flex-col gap-2 rounded-xl border bg-card p-3 sm:flex-row sm:items-center"
                  data-testid="review-row"
                  data-product-id={row.productId}
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5">
                      <Link
                        href={`/products/view?id=${row.productId}`}
                        className="font-medium hover:underline"
                      >
                        {row.name}
                      </Link>
                      {row.kinds.includes("custom") ? <CustomBadge /> : null}
                      {row.kinds.includes("quickAdd") ? (
                        <Badge
                          variant="outline"
                          className="h-5 border-amber-500/50 px-1.5 text-[10px] text-amber-700 dark:text-amber-400"
                        >
                          {t("quickAdd")}
                        </Badge>
                      ) : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {[
                        row.generic,
                        row.company,
                        t("stock", { qty: f.qty(row.stock) }),
                        row.createdAt
                          ? t("added", { date: f.date(row.createdAt) })
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    {row.catalogId ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => void withProduct(row, setLinking)}
                        data-testid="review-link"
                      >
                        <Link2 aria-hidden />
                        {t("link")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void approve(row)}
                      data-testid="review-approve"
                    >
                      {busy === row.productId ? (
                        <Loader2 className="animate-spin" aria-hidden />
                      ) : (
                        <CheckCircle2 aria-hidden />
                      )}
                      {t("approve")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {list.length > shown ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => setShown((n) => n + PAGE)}
            >
              {t("more")}
            </Button>
          ) : null}
        </>
      )}

      {linking ? (
        <LinkDialog
          product={linking}
          open
          onClose={() => setLinking(null)}
          onRebase={(hit) => setRebasing({ product: linking, hit })}
        />
      ) : null}
      <RebaseDialog
        product={rebasing?.product ?? null}
        hit={rebasing?.hit}
        onClose={() => setRebasing(null)}
        onDone={() => setRebasing(null)}
      />
    </div>
  );
}
