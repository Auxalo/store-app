"use client";

import { Pencil, ScanBarcode, SlidersHorizontal, Trash2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { BackLink } from "@/components/shared/back-link";
import { lazyPart } from "@/components/shared/lazy-part";
import { ListError } from "@/components/shared/load-more";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCategories, useCommand, useRecord } from "@/data/hooks";
import type { Product, StockMovement } from "@/db/local/types";
import { useBusinessType } from "@/hooks/use-business-type";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { levelsOf, listPriceFor, mrpOf } from "@/lib/packs";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/stores/preferences";
import { StockAdjustDialog } from "./stock-adjust-dialog";

// Loaded only when someone opens it: the Products pages stay as light as they were.
const LabelPrintDialog = dynamic(
  () =>
    import("@/components/labels/label-print-dialog").then(
      (m) => m.LabelPrintDialog,
    ),
  { ssr: false },
);

// A medicine's batches: only for a product that keeps them (never loaded for a grocery item).
const ProductBatches = dynamic(
  () => import("./product-batches").then((m) => m.ProductBatches),
  { ssr: false },
);

// A medicine's catalog side (link, class, banned / recalled, rebase): a pharmacy only.
const MedicinePanel = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/medicine-panel").then(
        (m) => m.MedicinePanel,
      ),
    ),
  { ssr: false },
);

import { StockBadge } from "./stock-badge";

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-end font-medium">{children}</dd>
    </div>
  );
}

export function ProductViewScreen() {
  const t = useTranslations();
  const { name: unitName } = useUnits();
  const packQty = usePackQty();
  const f = useFormat();
  const router = useRouter();
  const run = useCommand();
  const { role } = useProfile();
  const locale = usePreferences((s) => s.locale);
  const id = useSearchParams().get("id") ?? "";
  const pharmacy = useBusinessType() === "pharmacy";

  const [adjusting, setAdjusting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [labelling, setLabelling] = useState(false);

  const loaded = useRecord("products", id);
  const product = loaded.record as Product | undefined;
  const categories = useCategories();
  const category = product?.categoryId
    ? categories?.find((c) => c.id === product.categoryId)
    : undefined;
  const movements = (loaded.extra.stockMovements ??
    []) as unknown as StockMovement[];

  if (loaded.status === "loading")
    return <Skeleton className="mx-auto h-64 w-full max-w-2xl" />;
  if (loaded.status === "error")
    return <ListError onRetry={() => router.refresh()} />;
  if (!product || loaded.status === "missing" || product.deletedAt) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("products.notFound")}
      </p>
    );
  }

  const unit = unitName(product.unit);
  const title = product.name;

  async function remove() {
    try {
      await run("product.delete", { id }, { baseVersion: product?.version });
      router.replace("/products");
    } catch {
      toast.error(t("common.somethingWrong"));
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <BackLink href="/products" label={t("nav.products")} />
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-xl font-semibold">{title}</h2>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            variant="outline"
            aria-label={t("labels.print")}
            onClick={() => setLabelling(true)}
            data-testid="open-labels"
          >
            <ScanBarcode aria-hidden />
            <span className="max-sm:sr-only">{t("labels.print")}</span>
          </Button>
          {can(role, "product.edit") ? (
            <Button
              asChild
              variant="outline"
              size="icon"
              aria-label={t("common.edit")}
            >
              <Link href={`/products/edit?id=${id}`}>
                <Pencil aria-hidden />
              </Link>
            </Button>
          ) : null}
          {can(role, "product.edit") ? (
            <Button
              variant="outline"
              size="icon"
              aria-label={t("common.delete")}
              onClick={() => setDeleting(true)}
            >
              <Trash2 aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>

      <Card>
        <CardContent className="pt-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm text-muted-foreground">
                {t("products.stock")}
              </p>
              <p
                className={cn(
                  "text-3xl font-semibold",
                  product.stock < 0 && "text-destructive",
                )}
              >
                {product.packs?.length ? (
                  // In its levels: "4 box 7 strip 6 tab".
                  <span className="text-2xl" data-testid="pack-stock">
                    {packQty(product.stock, product)}
                  </span>
                ) : (
                  <>
                    {f.qty(product.stock)}{" "}
                    <span className="text-base font-normal text-muted-foreground">
                      {unit}
                    </span>
                  </>
                )}
              </p>
              <div className="mt-1">
                <StockBadge product={product} />
              </div>
            </div>
            {can(role, "stock.adjust") ? (
              <Button onClick={() => setAdjusting(true)}>
                <SlidersHorizontal aria-hidden />
                {t("products.adjustStock")}
              </Button>
            ) : null}
          </div>
          <dl className="mt-3 divide-y">
            {product.packs?.length || mrpOf(product) ? (
              // A price for each level it is sold in, from the MRP when it has one.
              levelsOf(product).map((level) => (
                <Row
                  key={level.unit}
                  label={`${t("products.sellingPrice")} · ${t("products.mrpForOne", { unit: unitName(level.unit) })}`}
                >
                  {f.money(listPriceFor(product, level.base))}
                </Row>
              ))
            ) : (
              <Row label={t("products.sellingPrice")}>
                {f.money(product.sellingPrice)}
              </Row>
            )}
            {mrpOf(product) ? (
              <Row label={t("products.mrp")}>
                {f.money(product.mrp ?? 0)}
                {(product.mrpPer ?? 1) > 1
                  ? ` / ${f.integer(product.mrpPer ?? 1)} ${unit}`
                  : ""}
              </Row>
            ) : null}
            {product.aliases ? (
              <Row label={t("products.aliases")}>{product.aliases}</Row>
            ) : null}
            {product.maxDiscountBp === 0 ? (
              <Row label={t("products.noDiscount")}>
                <Badge variant="secondary">
                  {t("products.noDiscountBadge")}
                </Badge>
              </Row>
            ) : null}
            {can(role, "purchasePrice.view") &&
            product.purchasePrice !== undefined ? (
              <Row label={t("products.purchasePrice")}>
                {f.money(product.purchasePrice)}
              </Row>
            ) : null}
            {product.sku ? (
              <Row label={t("products.sku")}>{product.sku}</Row>
            ) : null}
            {product.barcode ? (
              <Row label={t("products.barcode")}>{product.barcode}</Row>
            ) : null}
            {category ? (
              <Row label={t("products.category")}>
                {locale === "bn" && category.nameBn
                  ? category.nameBn
                  : category.name}
              </Row>
            ) : null}
            {product.lowStockThreshold > 0 ? (
              <Row label={t("products.lowStockThreshold")}>
                {f.qty(product.lowStockThreshold)} {unit}
              </Row>
            ) : null}
            {product.description ? (
              <Row label={t("products.description")}>{product.description}</Row>
            ) : null}
            {!product.isActive ? (
              <Row label={t("products.active")}>
                <Badge variant="secondary">{t("products.inactive")}</Badge>
              </Row>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      {pharmacy ? <MedicinePanel product={product} /> : null}

      {product.trackBatch ? <ProductBatches product={product} /> : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("products.history")}</CardTitle>
        </CardHeader>
        <CardContent>
          {movements.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("products.noHistory")}
            </p>
          ) : (
            <ul className="divide-y" data-testid="movement-list">
              {movements.map((m) => (
                <li
                  key={m.id}
                  className="flex items-center justify-between gap-3 py-2 text-sm"
                  data-testid="movement-row"
                >
                  <div className="min-w-0">
                    <p className="font-medium">
                      {t(`inventory.movementTypes.${m.type}`)}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {f.dateTime(m.createdAt)}
                      {m.reason &&
                      t.has(
                        `pharmacy.batches.writeOffReasons.${m.reason}` as never,
                      )
                        ? ` · ${t(`pharmacy.batches.writeOffReasons.${m.reason}` as never)}`
                        : ""}
                      {m.note ? ` · ${m.note}` : ""}
                    </p>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 font-semibold",
                      m.qtyDelta < 0 ? "text-destructive" : "text-emerald-600",
                    )}
                  >
                    {m.qtyDelta > 0 ? "+" : ""}
                    {product.packs?.length
                      ? packQty(m.qtyDelta, product)
                      : f.qty(m.qtyDelta)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <StockAdjustDialog
        product={adjusting ? product : null}
        onClose={() => setAdjusting(false)}
      />

      {labelling ? (
        <LabelPrintDialog
          product={product}
          open
          onOpenChange={(open) => !open && setLabelling(false)}
        />
      ) : null}

      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("products.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("products.deleteBody", { name: title })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void remove()}>
              {t("common.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
