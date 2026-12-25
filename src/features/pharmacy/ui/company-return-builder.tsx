"use client";

import { ArrowRight, PackageX, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PartyPicker } from "@/components/parties/party-picker";
import { PackQtyInput } from "@/components/products/pack-qty-input";
import { BackLink } from "@/components/shared/back-link";
import { EmptyState } from "@/components/shared/empty-state";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommand } from "@/data/hooks";
import type { Batch, Product } from "@/db/local/types";
import {
  useBatchesOf,
  useExpiryText,
  useProductsOf,
  useShopToday,
} from "@/hooks/use-batches";
import { usePackQty } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { fefoCompare } from "@/lib/batches";
import {
  COMPANY_RETURN_REASONS,
  type CompanyReturnGroup,
  type CompanyReturnReason,
  stripBaseOf,
  suggestedReturnQty,
} from "@/lib/company-returns";
import { expiryState } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { cn } from "@/lib/utils";
import { useCompanyReturnBuilder } from "@/reports/use-company-returns";
import {
  draftValue,
  overBatch,
  type ReturnDraftLine,
  returnLinesOf,
  sentLines,
} from "../core/return-lines";
import { ShopProductSearch } from "./product-search";

/** At most this many batches go on one return (the command's own limit). */
const MAX_LINES = 200;

/** A return being put together: a company's group, or one started from nothing. */
type Chosen = Pick<
  CompanyReturnGroup,
  "companyId" | "companyName" | "supplierId" | "supplierName" | "lines"
>;

const BLANK: Chosen = {
  companyId: null,
  companyName: "",
  supplierId: null,
  supplierName: "",
  lines: [],
};

/**
 * A new company return (plan §9.3): what has expired or expires within 90 days, by the company that
 * made it and the supplier who takes it back. One company is one return: choose it, set the
 * quantities the representative takes (whole strips are suggested) and save. The goods leave stock
 * now; the money comes later, on the return's own page.
 */
export function CompanyReturnBuilderScreen() {
  const t = useTranslations("pharmacy.companyReturns");
  const f = useFormat();
  const builder = useCompanyReturnBuilder();
  const [chosen, setChosen] = useState<Chosen | null>(null);

  if (chosen)
    return <ReturnForm chosen={chosen} onBack={() => setChosen(null)} />;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <BackLink href="/pharmacy/returns" label={t("title")} />
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">{t("newTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("newIntro")}</p>
        </div>
        <Button
          variant="outline"
          onClick={() => setChosen(BLANK)}
          data-testid="blank-return"
        >
          <Plus aria-hidden />
          {t("blank")}
        </Button>
      </div>
      {!builder ? (
        <Skeleton className="h-32 w-full" />
      ) : builder.groups.length === 0 ? (
        <EmptyState
          icon={PackageX}
          title={t("nothingToReturn")}
          hint={t("nothingToReturnHint")}
        />
      ) : (
        <ul className="flex flex-col gap-2" data-testid="return-groups">
          {builder.groups.map((g) => {
            const expired = g.lines.filter((l) => l.state === "expired").length;
            return (
              <li key={g.key}>
                <button
                  type="button"
                  onClick={() => setChosen(g)}
                  className="flex w-full items-center gap-3 rounded-xl border bg-card p-3 text-start text-sm hover:bg-muted/50"
                  data-testid="return-group"
                  data-via={g.via}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {g.companyName || t("noCompany")}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {t("groupLine", {
                        count: g.lines.length,
                        n: f.integer(g.lines.length),
                      })}
                      {expired > 0
                        ? ` · ${t("groupExpired", { n: f.integer(expired) })}`
                        : ""}
                    </span>
                    {g.supplierId ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        {t("supplierIs", { name: g.supplierName })}
                      </span>
                    ) : (
                      <span className="block text-xs font-medium text-amber-600">
                        {t("fixCompany")}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-semibold">
                    {f.money(g.value)}
                  </span>
                  <ArrowRight
                    className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                    aria-hidden
                  />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const draftOf = (l: CompanyReturnGroup["lines"][number]): ReturnDraftLine => ({
  batchId: l.batchId,
  productId: l.productId,
  productName: l.productName,
  on: l.suggestedQtyBase > 0,
  qtyBase: l.suggestedQtyBase,
  reason: l.reason,
});

function ReturnForm({
  chosen,
  onBack,
}: {
  chosen: Chosen;
  onBack: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const tc = useTranslations("common");
  const f = useFormat();
  const router = useRouter();
  const run = useCommand();
  const refusal = useRefusalText();
  const today = useShopToday();
  const [lines, setLines] = useState<ReturnDraftLine[]>(() =>
    chosen.lines.map(draftOf),
  );
  const [supplier, setSupplier] = useState({
    id: chosen.supplierId,
    name: chosen.supplierName,
  });
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [repName, setRepName] = useState("");
  const [slipNo, setSlipNo] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  // The same return however often it is sent (a retry after a lost answer is not a second one).
  const ids = useRef({ id: newId(), operationId: newId() });

  const productIds = useMemo(
    () => [...new Set(lines.map((l) => l.productId))].sort(),
    [lines],
  );
  const products = useProductsOf(productIds);
  const batchesOf = useBatchesOf(productIds);
  const batches = useMemo(
    () =>
      new Map(
        [...(batchesOf?.values() ?? [])].flat().map((b) => [b.id, b] as const),
      ),
    [batchesOf],
  );
  const ready = !!products && !!batchesOf;

  const patch = (batchId: string, change: Partial<ReturnDraftLine>) => {
    setConfirmed(false);
    setLines((all) =>
      all.map((l) => (l.batchId === batchId ? { ...l, ...change } : l)),
    );
  };
  const priceOf = (l: ReturnDraftLine) =>
    draftValue(
      l,
      batches.get(l.batchId),
      products?.get(l.productId)?.purchasePrice ?? 0,
    );
  const sending = sentLines(lines);
  const total = sending.reduce((n, l) => n + priceOf(l), 0);
  const over = ready ? overBatch(lines, batches) : [];
  const tooMany = sending.length > MAX_LINES;
  const canSave =
    ready &&
    !saving &&
    sending.length > 0 &&
    !tooMany &&
    !!supplier.id &&
    (over.length === 0 || confirmed);

  async function save() {
    if (!canSave || !products) return;
    setSaving(true);
    try {
      await run(
        "purchaseReturn.create",
        {
          id: ids.current.id,
          supplierId: supplier.id,
          lines: returnLinesOf(lines, products, batches),
          settlement: "later",
          notes: notes.trim(),
          ...(repName.trim() ? { repName: repName.trim() } : {}),
          ...(slipNo.trim() ? { slipNo: slipNo.trim() } : {}),
          ...(chosen.companyId ? { companyId: chosen.companyId } : {}),
          ...(chosen.companyName ? { companyName: chosen.companyName } : {}),
        },
        { operationId: ids.current.operationId },
      );
      toast.success(t("created"));
      router.push(
        `/pharmacy/returns/view?id=${encodeURIComponent(ids.current.id)}`,
      );
    } catch (error) {
      toast.error(refusal(error));
      setSaving(false);
    }
  }

  return (
    <>
      <form
        className="mx-auto flex w-full max-w-3xl flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <button
          type="button"
          onClick={onBack}
          className="self-start text-sm text-muted-foreground hover:text-foreground"
        >
          ← {t("otherCompanies")}
        </button>
        <div>
          <h2 className="text-xl font-semibold">
            {chosen.companyName || t("newTitle")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("formIntro")}</p>
        </div>

        <Field>
          <FieldLabel>{t("supplier")}</FieldLabel>
          <Button
            type="button"
            variant="outline"
            className={cn(
              "justify-start",
              !supplier.id && "border-amber-500 text-amber-700",
            )}
            onClick={() => setSupplierOpen(true)}
            data-testid="return-supplier"
          >
            {supplier.id ? supplier.name : t("chooseSupplier")}
          </Button>
          {chosen.companyId && !chosen.supplierId && supplier.id ? (
            <p className="text-xs text-muted-foreground">
              {t("mapHint", { name: chosen.companyName || t("noCompany") })}{" "}
              <Link
                href={`/suppliers/view?id=${encodeURIComponent(supplier.id)}`}
                className="font-medium text-primary hover:underline"
              >
                {t("mapLink")}
              </Link>
            </p>
          ) : null}
        </Field>

        {!ready ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <ul className="flex flex-col gap-2" data-testid="return-draft-lines">
            {lines.map((l) => (
              <DraftLine
                key={l.batchId}
                line={l}
                product={products.get(l.productId)}
                batch={batches.get(l.batchId)}
                value={priceOf(l)}
                today={today}
                onChange={(change) => patch(l.batchId, change)}
                onRemove={() =>
                  setLines((all) => all.filter((x) => x.batchId !== l.batchId))
                }
              />
            ))}
          </ul>
        )}
        <AddBatch
          taken={lines.map((l) => l.batchId)}
          today={today}
          onAdd={(line) => setLines((all) => [...all, line])}
        />

        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="return-rep">{t("repName")}</FieldLabel>
              <Input
                id="return-rep"
                value={repName}
                maxLength={120}
                onChange={(e) => setRepName(e.target.value)}
                data-testid="return-rep"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="return-slip">{t("slipNo")}</FieldLabel>
              <Input
                id="return-slip"
                value={slipNo}
                maxLength={60}
                onChange={(e) => setSlipNo(e.target.value)}
                data-testid="return-slip"
              />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="company-return-notes">{t("notes")}</FieldLabel>
            <Input
              id="company-return-notes"
              value={notes}
              maxLength={300}
              onChange={(e) => setNotes(e.target.value)}
            />
          </Field>
        </FieldGroup>

        {over.length > 0 ? (
          <label
            htmlFor="return-over"
            className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-sm"
            data-testid="return-over"
          >
            <Checkbox
              id="return-over"
              checked={confirmed}
              onCheckedChange={(v) => setConfirmed(v === true)}
            />
            <span>
              {t("overConfirm", {
                names: [...new Set(over.map((l) => l.productName))].join(", "),
              })}
            </span>
          </label>
        ) : null}
        {tooMany ? (
          <p className="text-sm text-destructive" role="alert">
            {t("tooMany", { n: f.integer(MAX_LINES) })}
          </p>
        ) : null}

        <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] flex items-center justify-between gap-3 rounded-xl border bg-card p-3 md:bottom-2">
          <div>
            <p className="text-xs text-muted-foreground">
              {t("valueAtCost", {
                count: sending.length,
                n: f.integer(sending.length),
              })}
            </p>
            <p className="text-lg font-semibold" data-testid="return-value">
              {f.money(total)}
            </p>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onBack}>
              {tc("cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!canSave}
              data-testid="save-company-return"
            >
              {t("save")}
            </Button>
          </div>
        </div>
      </form>
      {/* Outside the form: its own "add supplier" form must not submit this one (portals bubble). */}
      <PartyPicker
        kind="supplier"
        open={supplierOpen}
        onOpenChange={setSupplierOpen}
        selectedId={supplier.id}
        onSelect={(id, name) => setSupplier({ id, name: id ? name : "" })}
        noneLabel={t("chooseSupplier")}
      />
    </>
  );
}

function ReasonSelect({
  value,
  onChange,
}: {
  value: CompanyReturnReason;
  onChange: (reason: CompanyReturnReason) => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  return (
    <Select
      value={value}
      onValueChange={(v) => onChange(v as CompanyReturnReason)}
    >
      <SelectTrigger
        className="h-9 w-auto text-xs"
        aria-label={t("reason")}
        data-testid="return-reason"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {COMPANY_RETURN_REASONS.map((r) => (
          <SelectItem key={r} value={r}>
            {t(`reasons.${r}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function DraftLine({
  line,
  product,
  batch,
  value,
  today,
  onChange,
  onRemove,
}: {
  line: ReturnDraftLine;
  product: Product | undefined;
  batch: Batch | undefined;
  value: number;
  today: string;
  onChange: (change: Partial<ReturnDraftLine>) => void;
  onRemove: () => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const f = useFormat();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const state = batch ? expiryState(batch.expiry, today) : "none";
  const holds = batch?.qty ?? 0;
  const checkId = `return-line-${line.batchId}`;
  return (
    <li
      className={cn(
        "flex flex-col gap-2 rounded-xl border bg-card p-3 text-sm",
        !line.on && "opacity-70",
      )}
      data-testid="return-draft-line"
      data-batch-id={line.batchId}
    >
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={checkId}
          className="mt-0.5"
          checked={line.on}
          onCheckedChange={(v) => onChange({ on: v === true })}
          data-testid="return-line-on"
        />
        <label htmlFor={checkId} className="min-w-0 flex-1">
          <span className="block truncate font-medium">{line.productName}</span>
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="font-mono">{batch?.batchNo || "—"}</span>
            <span
              className={cn(
                state === "near" && "text-amber-600",
                state === "expired" && "text-destructive",
              )}
            >
              {expiryText(batch?.expiry)}
            </span>
            <span>
              {t("holds", {
                value: product ? packQty(holds, product) : f.qty(holds),
              })}
            </span>
            {batch && batch.status !== "active" ? (
              <Badge variant="secondary">{t("setAside")}</Badge>
            ) : null}
          </span>
        </label>
        <span className="shrink-0 font-semibold">
          {line.on ? f.money(value) : "—"}
        </span>
        <button
          type="button"
          onClick={onRemove}
          aria-label={t("removeLine")}
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-4" aria-hidden />
        </button>
      </div>
      {line.on && product ? (
        <div className="flex flex-wrap items-center justify-between gap-2 ps-6">
          <PackQtyInput
            product={product}
            value={line.qtyBase}
            onValue={(qtyBase) => onChange({ qtyBase })}
            initialFactor={
              line.qtyBase % (stripBaseOf(product) * 1000) === 0
                ? stripBaseOf(product)
                : 1
            }
            aria-label={t("qty")}
            testId="return-line-qty"
          />
          <ReasonSelect
            value={line.reason}
            onChange={(reason) => onChange({ reason })}
          />
        </div>
      ) : null}
    </li>
  );
}

/** A batch the list above does not have (damaged, recalled, the wrong item): any medicine, any batch. */
function AddBatch({
  taken,
  today,
  onAdd,
}: {
  taken: string[];
  today: string;
  onAdd: (line: ReturnDraftLine) => void;
}) {
  const t = useTranslations("pharmacy.companyReturns");
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const [product, setProduct] = useState<Product | null>(null);
  const batches = useBatchesOf(product ? [product.id] : []);
  const list = product
    ? [...(batches?.get(product.id) ?? [])]
        .filter(
          (b) => b.status !== "merged" && b.qty > 0 && !taken.includes(b.id),
        )
        .sort(fefoCompare)
    : [];
  return (
    <section className="flex flex-col gap-2 rounded-xl border border-dashed p-3">
      <h3 className="text-sm font-medium">{t("addOther")}</h3>
      <ShopProductSearch onPick={setProduct} testId="return-add-search" />
      {product ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">{product.name}</p>
          {!batches ? (
            <Skeleton className="h-10 w-full" />
          ) : list.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("noBatchToAdd")}</p>
          ) : (
            list.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => {
                  const state = expiryState(b.expiry, today);
                  onAdd({
                    batchId: b.id,
                    productId: product.id,
                    productName: product.name,
                    on: true,
                    qtyBase:
                      suggestedReturnQty(b.qty, stripBaseOf(product)).qtyBase ||
                      b.qty,
                    reason:
                      state === "expired"
                        ? "expired"
                        : state === "near"
                          ? "near_expiry"
                          : "damaged",
                  });
                  setProduct(null);
                }}
                className="flex items-center justify-between gap-2 rounded-lg border p-2 text-start text-xs hover:bg-muted"
                data-testid="return-add-batch"
              >
                <span className="font-mono">
                  {b.batchNo || "—"} · {expiryText(b.expiry)}
                </span>
                <span>{packQty(b.qty, product)}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
