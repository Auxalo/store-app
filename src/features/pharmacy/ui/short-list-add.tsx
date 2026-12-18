"use client";

import { Link2, User, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useDebounceValue } from "usehooks-ts";
import { PartyPicker } from "@/components/parties/party-picker";
import { MoneyField } from "@/components/pos/money-field";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCommand, useList, useRecord } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { usePaymentMethods } from "@/hooks/use-payment-methods";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { newId } from "@/lib/ids";
import { formatPackQty, levelsOf } from "@/lib/packs";
import { shortListQtyBase } from "@/lib/short-list";
import type { PaymentMethod } from "@/schemas/sale";
import type { ShortListPrefill } from "@/stores/counter-ui";

/**
 * "ঘাটতিতে যোগ" (add to the short list, plan §7.6): what a customer asked for that the shop does not
 * have. The item is a shop product, a catalog medicine or free text; how many, the customer's
 * mobile, and an optional advance (অগ্রিম) — recorded as the customer's deposit (store credit) and
 * used when the item is sold to them. Opened from the counter's search, the alternatives sheet's
 * "কোথাও নেই", and the short list itself.
 */
export function ShortListAddDialog({
  prefill,
  onClose,
}: {
  /** Open with this (null: closed). */
  prefill: ShortListPrefill | null;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.shortList");
  return (
    <ResponsiveDialog
      open={prefill !== null}
      onOpenChange={(o) => !o && onClose()}
      title={t("addTitle")}
      description={t("addHint")}
    >
      {prefill ? (
        <ShortListAddForm
          key={`${prefill.productId ?? ""}:${prefill.catalogId ?? ""}:${prefill.name}`}
          prefill={prefill}
          onDone={onClose}
        />
      ) : null}
    </ResponsiveDialog>
  );
}

function ShortListAddForm({
  prefill,
  onDone,
}: {
  prefill: ShortListPrefill;
  onDone: () => void;
}) {
  const t = useTranslations("pharmacy.shortList");
  const tc = useTranslations("common");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const methods = usePaymentMethods();
  const { name: unitName } = useUnits();

  const [name, setName] = useState(prefill.name.trim());
  const [linked, setLinked] = useState<{ id: string; name: string } | null>(
    prefill.productId ? { id: prefill.productId, name: prefill.name } : null,
  );
  const [qtyText, setQtyText] = useState("");
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(
    prefill.customerId
      ? { id: prefill.customerId, name: prefill.customerName ?? "" }
      : null,
  );
  const [pickingCustomer, setPickingCustomer] = useState(false);
  const [phone, setPhone] = useState("");
  const [advance, setAdvance] = useState<number | null>(null);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  // The customer's mobile, filled in when one is chosen (and the box is still empty).
  const buyer = useRecord("customers", customer?.id ?? null);
  const buyerPhone =
    (buyer.record as { phone?: string } | undefined)?.phone ?? "";
  useEffect(() => {
    if (buyerPhone) setPhone((p) => p || buyerPhone);
  }, [buyerPhone]);

  // A shop product with this name: linking it lets a purchase close the row and the order count boxes.
  const [q] = useDebounceValue(name.trim(), 200);
  const found = useList(
    "products",
    { q, active: "all" },
    { pageSize: 4, enabled: !linked && q.length >= 2 },
  );
  const matches: Product[] = !linked && q.length >= 2 ? found.items : [];

  // Linked to a shop product: the quantity typed is also read in its levels ("২ পাতা", "1 box"), so
  // today's order can count it in boxes. Free text alone keeps only the words.
  const linkedProduct = useRecord("products", linked?.id ?? null).record as
    | Product
    | undefined;
  const levels = linkedProduct ? levelsOf(linkedProduct) : [];
  const qtyBase = linkedProduct
    ? shortListQtyBase(
        qtyText,
        levels.map((l) => ({
          base: l.base,
          names: [l.unit, unitName(l.unit)],
        })),
      )
    : null;

  const advanceNeedsCustomer = (advance ?? 0) > 0 && !customer;
  const canSave = name.trim() !== "" && !advanceNeedsCustomer && !saving;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      await run("shortList.add", {
        id: newId(),
        productId: linked?.id ?? null,
        catalogId: linked ? null : (prefill.catalogId ?? null),
        name: name.trim(),
        qtyText: qtyText.trim(),
        ...(qtyBase !== null ? { qtyBase } : {}),
        customerId: customer?.id ?? null,
        customerPhone: phone.trim(),
        advance: advance ?? 0,
        paymentMethod: method,
        companyId: prefill.companyId ?? null,
        note: note.trim(),
      });
      toast.success(
        (advance ?? 0) > 0
          ? t("addedWithAdvance", { value: f.money(advance ?? 0) })
          : t("added"),
      );
      onDone();
    } catch (error) {
      toast.error(refusal(error));
      setSaving(false);
    }
  }

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        data-testid="short-list-add"
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="sl-name">{t("item")}</FieldLabel>
            <Input
              id="sl-name"
              autoFocus={!prefill.name}
              value={name}
              maxLength={120}
              placeholder={t("itemPlaceholder")}
              onChange={(e) => setName(e.target.value)}
              data-testid="short-list-name"
            />
            {linked ? (
              <span className="inline-flex items-center gap-1.5 self-start rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                <Link2 className="size-3" aria-hidden />
                {t("linked", { name: linked.name })}
                <button
                  type="button"
                  aria-label={t("unlink")}
                  onClick={() => setLinked(null)}
                >
                  <X className="size-3" aria-hidden />
                </button>
              </span>
            ) : matches.length > 0 ? (
              <ul
                className="flex flex-wrap gap-1"
                data-testid="short-list-match"
              >
                {matches.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="rounded-full border px-2 py-0.5 text-xs hover:bg-muted"
                      onClick={() => {
                        setLinked({ id: p.id, name: p.name });
                        setName(p.name);
                      }}
                    >
                      {p.name}
                    </button>
                  </li>
                ))}
              </ul>
            ) : prefill.catalogId ? (
              <FieldDescription>{t("fromCatalog")}</FieldDescription>
            ) : null}
          </Field>
          <Field>
            <FieldLabel htmlFor="sl-qty">{t("qty")}</FieldLabel>
            <Input
              id="sl-qty"
              autoFocus={!!prefill.name}
              value={qtyText}
              maxLength={40}
              placeholder={t("qtyPlaceholder")}
              onChange={(e) => setQtyText(e.target.value)}
              data-testid="short-list-qty"
            />
            {qtyBase !== null ? (
              <FieldDescription data-testid="short-list-qty-read">
                {t("qtyRead", {
                  qty: formatPackQty(qtyBase, levels, unitName, f.number),
                })}
              </FieldDescription>
            ) : null}
          </Field>
          <Field>
            <FieldLabel>{t("customer")}</FieldLabel>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-w-0 flex-1 justify-start"
                onClick={() => setPickingCustomer(true)}
                data-testid="short-list-customer"
              >
                <User aria-hidden />
                <span className="truncate">
                  {customer ? customer.name : t("noCustomer")}
                </span>
              </Button>
              {customer ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("clearCustomer")}
                  onClick={() => setCustomer(null)}
                >
                  <X aria-hidden />
                </Button>
              ) : null}
            </div>
          </Field>
          <Field>
            <FieldLabel htmlFor="sl-phone">{t("phone")}</FieldLabel>
            <Input
              id="sl-phone"
              value={phone}
              maxLength={30}
              inputMode="tel"
              onChange={(e) => setPhone(e.target.value)}
              data-testid="short-list-phone"
            />
          </Field>
          <Field data-invalid={advanceNeedsCustomer}>
            <FieldLabel htmlFor="sl-advance">
              {t("advance")} ({f.symbol})
            </FieldLabel>
            <div className="flex gap-2">
              <MoneyField
                id="sl-advance"
                className="min-w-0 flex-1"
                value={advance}
                onValue={setAdvance}
                aria-invalid={advanceNeedsCustomer}
                data-testid="short-list-advance"
              />
              {(advance ?? 0) > 0 ? (
                <Select
                  value={method}
                  onValueChange={(v) => setMethod(v as PaymentMethod)}
                >
                  <SelectTrigger
                    className="w-auto shrink-0"
                    aria-label={t("method")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {methods.pickable(method).map((m) => (
                      <SelectItem key={m.code} value={m.code}>
                        {methods.name(m.code)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
            </div>
            {advanceNeedsCustomer ? (
              <p className="text-xs text-destructive" role="alert">
                {t("advanceNeedsCustomer")}
              </p>
            ) : (
              <FieldDescription>{t("advanceHint")}</FieldDescription>
            )}
          </Field>
          <Field>
            <FieldLabel htmlFor="sl-note">{t("note")}</FieldLabel>
            <Input
              id="sl-note"
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onDone}>
              {tc("cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!canSave}
              data-testid="short-list-save"
            >
              {t("add")}
            </Button>
          </div>
        </FieldGroup>
      </form>
      {/* Outside the form: its own "add customer" form must not submit this one (portals bubble). */}
      <PartyPicker
        kind="customer"
        open={pickingCustomer}
        onOpenChange={setPickingCustomer}
        selectedId={customer?.id ?? null}
        onSelect={(id, label) => setCustomer(id ? { id, name: label } : null)}
        noneLabel={t("noCustomer")}
      />
    </>
  );
}
