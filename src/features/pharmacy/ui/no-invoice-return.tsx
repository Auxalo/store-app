"use client";

import { ShieldAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { PackQtyInput } from "@/components/products/pack-qty-input";
import { ReturnList } from "@/components/returns/return-list";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCommand } from "@/data/hooks";
import type { Product, ReturnDoc } from "@/db/local/types";
import { useBatchesOf, useExpiryText } from "@/hooks/use-batches";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { fefoCompare } from "@/lib/batches";
import { noInvoiceUnitPrice } from "@/lib/counter-returns";
import { newId } from "@/lib/ids";
import { lineTotal } from "@/lib/qty";
import { lineLevel } from "../core/return-lines";
import { ShopProductSearch } from "./product-search";

const NO_BATCH = "none";

/**
 * A customer return without an invoice (plan §9.1; §12 row 49): refused as a rule, so only an owner
 * or manager comes here. The refund is what the medicine costs the shop now, the goods never go back
 * on the shelf, a reason is required, and it is written down for the owner.
 */
export function NoInvoiceReturnButton() {
  const t = useTranslations("pharmacy.noInvoice");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => setOpen(true)}
        data-testid="no-invoice-return"
      >
        <ShieldAlert aria-hidden />
        {t("title")}
      </Button>
      <ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title={t("title")}
        description={t("rule")}
      >
        {open ? <NoInvoiceForm onDone={() => setOpen(false)} /> : null}
      </ResponsiveDialog>
    </>
  );
}

function NoInvoiceForm({ onDone }: { onDone: () => void }) {
  const t = useTranslations("pharmacy.noInvoice");
  const tb = useTranslations("pharmacy.batches");
  const tc = useTranslations("common");
  const f = useFormat();
  const expiryText = useExpiryText();
  const { name: unitName } = useUnits();
  const run = useCommand();
  const refusal = useRefusalText();
  const [product, setProduct] = useState<Product | null>(null);
  const [batchId, setBatchId] = useState(NO_BATCH);
  const [qtyBase, setQtyBase] = useState(0);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const ids = useRef({ id: newId(), operationId: newId() });

  const batches = useBatchesOf(product?.trackBatch ? [product.id] : []);
  const list = product
    ? [...(batches?.get(product.id) ?? [])]
        .filter((b) => b.status !== "merged")
        .sort(fefoCompare)
    : [];
  const batch = list.find((b) => b.id === batchId);
  const level = product && qtyBase > 0 ? lineLevel(product, qtyBase) : null;
  const unitPrice =
    product && level
      ? noInvoiceUnitPrice(batch, product.purchasePrice ?? 0, level.factor)
      : 0;
  const refund = level ? lineTotal(unitPrice, level.qty) : 0;
  const canSave =
    !saving && !!product && !!level && !!batches && reason.trim() !== "";

  async function save() {
    if (!canSave || !product || !level) return;
    setSaving(true);
    try {
      await run(
        "saleReturn.create",
        {
          id: ids.current.id,
          noInvoice: true,
          restock: false,
          settlement: "cash",
          cashBack: refund,
          notes: reason.trim(),
          lines: [
            {
              itemIndex: 0,
              productId: product.id,
              productName: product.name,
              ...level,
              qtyBase,
              unitPrice,
              ...(batch
                ? { batches: [{ batchId: batch.id, qty: qtyBase }] }
                : {}),
              restock: false,
            },
          ],
        },
        { operationId: ids.current.operationId },
      );
      toast.success(t("saved", { value: f.money(refund) }));
      onDone();
    } catch (error) {
      toast.error(refusal(error));
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <FieldGroup>
        {product ? (
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 truncate font-medium">{product.name}</p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setProduct(null);
                setBatchId(NO_BATCH);
                setQtyBase(0);
              }}
            >
              {t("change")}
            </Button>
          </div>
        ) : (
          <ShopProductSearch
            onPick={setProduct}
            testId="no-invoice-search"
            autoFocus
          />
        )}
        {product ? (
          <>
            {product.trackBatch ? (
              <Field>
                <FieldLabel>{t("batch")}</FieldLabel>
                <Select value={batchId} onValueChange={setBatchId}>
                  <SelectTrigger
                    className="w-full"
                    data-testid="no-invoice-batch"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_BATCH}>{t("noBatch")}</SelectItem>
                    {list.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.batchNo || tb("noBatchNo")} · {expiryText(b.expiry)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
            <Field>
              <FieldLabel>{tb("qty")}</FieldLabel>
              <PackQtyInput
                key={product.id}
                product={product}
                value={qtyBase}
                onValue={setQtyBase}
                aria-label={tb("qty")}
                testId="no-invoice-qty"
              />
            </Field>
          </>
        ) : null}
        <Field>
          <FieldLabel htmlFor="no-invoice-reason">{t("reason")}</FieldLabel>
          <Input
            id="no-invoice-reason"
            value={reason}
            maxLength={300}
            onChange={(e) => setReason(e.target.value)}
            data-testid="no-invoice-reason"
          />
        </Field>
        <p className="text-xs text-muted-foreground">{t("notRestocked")}</p>
        <div className="flex items-center justify-between font-semibold">
          <span>
            {t("refund")}
            {level ? (
              <span className="ms-1 text-xs font-normal text-muted-foreground">
                {f.qty(level.qty)} {unitName(level.unit)} × {f.money(unitPrice)}
              </span>
            ) : null}
          </span>
          <span data-testid="no-invoice-refund">{f.money(refund)}</span>
        </div>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onDone}>
            {tc("cancel")}
          </Button>
          <Button
            type="submit"
            disabled={!canSave}
            data-testid="no-invoice-save"
          >
            {tc("save")}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

/** One made before: what came back and why, and cancelling it (it has no sale to open). */
export function NoInvoiceReturnView({
  ret,
  onClose,
}: {
  ret: ReturnDoc | null;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.noInvoice");
  const f = useFormat();
  const { name: unitName } = useUnits();
  return (
    <ResponsiveDialog
      open={ret !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("title")}
      description={ret?.returnNo}
    >
      {ret ? (
        <div className="flex flex-col gap-3">
          <ul className="divide-y text-sm">
            {ret.lines.map((l) => (
              <li
                key={l.itemIndex}
                className="flex justify-between gap-3 py-1.5"
              >
                <span className="min-w-0">
                  {l.productName} × {f.qty(l.qty)} {unitName(l.unit)}
                </span>
                <span className="shrink-0">{f.money(l.amount ?? 0)}</span>
              </li>
            ))}
          </ul>
          <ReturnList
            returns={[ret]}
            title={t("title")}
            testId="no-invoice-entry"
          />
        </div>
      ) : null}
    </ResponsiveDialog>
  );
}
