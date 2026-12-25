"use client";

import { Copy, MessageCircle, Share2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import type { StoreProfile } from "@/components/settings/settings-screen";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import type { Sale, SaleItem } from "@/db/local/types";
import type { ReceiptExchange } from "@/features/pharmacy/core/receipt";
import { usePaymentMethods } from "@/hooks/use-payment-methods";
import { usePharmacyReceipt } from "@/hooks/use-pharmacy";
import { useSetting } from "@/hooks/use-setting";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { normalizePhone } from "@/lib/phone";
import {
  receiptLineDetail,
  saysPricesIncludeVat,
} from "@/lib/print/receipt-model";
import { itemCount, saleStanding } from "@/lib/sale-math";
import { receiptTaxLine } from "@/lib/tax";

const NO_PROFILE: StoreProfile = { name: "", address: "", phone: "" };

/** Shop setting: Share offers "WhatsApp" straight to the customer's chat first (on unless turned off). */
export const WHATSAPP_DIRECT_KEY = "share.whatsappDirect";

/** WhatsApp's own link: opens the chat with that number (saved in the phone or not), the text typed in. */
export const whatsappLink = (phone: string, text: string) =>
  `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;

/** A number WhatsApp understands: country code first, digits only (01711000001 → 8801711000001). */
export function whatsappNumber(phone: string | undefined): string {
  const digits = normalizePhone(phone ?? "").replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.startsWith("880")) return digits;
  if (digits.startsWith("0")) return `88${digits}`;
  return digits;
}

/**
 * Sends the invoice as a message: the phone's own share sheet (WhatsApp, Messenger, SMS ...) where
 * there is one; on a computer a small window with "WhatsApp" (to the customer's number when known)
 * and "copy". It is plain text, so it works offline too and reads well in any chat app.
 * With "WhatsApp directly" on (Customize, on by default) Share first asks: WhatsApp, straight to the
 * customer's chat, or another app.
 */
export function ShareReceiptButton({
  sale,
  items,
  storeName,
  className,
  patientName,
  exchange,
}: {
  sale: Sale;
  items: SaleItem[];
  storeName: string;
  className?: string;
  /** The patient's name a pharmacy sale's prescription captured. */
  patientName?: string;
  /** The exchange it was made in (see useReceiptExchange). */
  exchange?: ReceiptExchange;
}) {
  const t = useTranslations("receipt");
  const tu = useUnits().name;
  const tp = usePaymentMethods().name;
  const f = useFormat();
  const profile = useSetting<StoreProfile>("store.profile", NO_PROFILE).value;
  const footer = useSetting<string>("receipt.footer", "").value;
  const direct = useSetting<boolean>(WHATSAPP_DIRECT_KEY, true).value !== false;
  const [open, setOpen] = useState(false);
  // A pharmacy's licence and pharmacist, and the batch of each line (a message has room for it).
  const pharmacy = usePharmacyReceipt("80mm");

  const text = () => {
    const lines: string[] = [];
    lines.push(profile.name || storeName);
    if (profile.address) lines.push(profile.address);
    if (profile.phone) lines.push(profile.phone);
    lines.push(...pharmacy.header(sale));
    lines.push(
      "",
      `${t("invoice")}: ${sale.invoiceNo}`,
      `${t("date")}: ${f.dateTime(sale.createdAt)}`,
    );
    if (sale.customerName) lines.push(`${t("customer")}: ${sale.customerName}`);
    lines.push(`${t("itemCount")}: ${f.integer(itemCount(items))}`);
    lines.push("--------------------");
    for (const item of items) {
      lines.push(
        `${item.productName}  ${receiptLineDetail(item, tu, f)} = ${f.money(item.lineTotal, "always")}`,
      );
      const batch = pharmacy.batchLine(item);
      if (batch) lines.push(`  ${batch}`);
      for (const note of pharmacy.lineNotes(item)) lines.push(`  ${note}`);
    }
    lines.push("--------------------");
    if (sale.discount > 0)
      lines.push(`${t("discount")}: − ${f.money(sale.discount, "always")}`);
    const taxLine = receiptTaxLine(sale, t("tax"));
    const taxText = taxLine
      ? [`${taxLine.label}: ${f.money(taxLine.amount, "always")}`]
      : [];
    if (sale.taxInclusive === false) lines.push(...taxText);
    lines.push(`${t("total")}: ${f.money(sale.total, "always")}`);
    if (sale.taxInclusive !== false) lines.push(...taxText);
    if ((sale.creditUsed ?? 0) > 0)
      lines.push(
        `${t("paidFromCredit")}: ${f.money(sale.creditUsed ?? 0, "always")}`,
      );
    lines.push(
      `${t("paid")}: ${f.money(sale.paid, "always")} (${tp(sale.paymentMethod)})`,
    );
    if ((sale.toAccount ?? 0) > 0)
      lines.push(
        `${t("toAccount")}: ${f.money(sale.toAccount ?? 0, "always")}`,
      );
    if (sale.due > 0) lines.push(`${t("due")}: ${f.money(sale.due, "always")}`);
    if (sale.customerId) {
      const { before, after } = saleStanding(sale);
      if (before > 0)
        lines.push(`${t("previousDue")}: ${f.money(before, "always")}`);
      if (before > 0 && after >= 0)
        lines.push(`${t("totalDue")}: ${f.money(after, "always")}`);
      if (after < 0)
        lines.push(`${t("advance")}: ${f.money(-after, "always")}`);
    }
    // The patient's name, and the signature line on an antibiotic bill (pharmacy).
    const extra = pharmacy.footer(items, patientName, exchange);
    if (extra.length > 0) lines.push("", ...extra);
    // MRPs include VAT: a sale priced from them says so (read from the sale, not the shop's kind now).
    if (saysPricesIncludeVat(sale, items))
      lines.push("", t("pricesIncludeVat"));
    lines.push("", footer || t("thanks"));
    return lines.join("\n");
  };

  async function share() {
    const message = text();
    if (typeof navigator !== "undefined" && "share" in navigator) {
      try {
        await navigator.share({
          title: `${t("invoice")} ${sale.invoiceNo}`,
          text: message,
        });
        return;
      } catch (error) {
        // Closing the share sheet is not a failure; anything else falls back to the window.
        if ((error as Error).name === "AbortError") return;
      }
    }
    setOpen(true);
  }

  async function copy(message: string) {
    try {
      await navigator.clipboard.writeText(message);
      toast.success(t("shareCopied"));
    } catch {
      toast.error(t("shareCopyFailed"));
    }
  }

  const message = open ? text() : "";
  const phone = whatsappNumber(sale.customerPhone);
  const whatsapp = whatsappLink(phone, message);

  const button = (
    <Button
      variant="outline"
      className={className}
      onClick={direct ? undefined : () => void share()}
      data-testid="share-receipt"
    >
      <Share2 aria-hidden />
      {t("share")}
    </Button>
  );

  return (
    <>
      {direct ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuItem
              onSelect={() => {
                window.open(
                  whatsappLink(phone, text()),
                  "_blank",
                  "noopener,noreferrer",
                );
              }}
              data-testid="share-direct-whatsapp"
            >
              <MessageCircle aria-hidden />
              {phone
                ? t("shareWhatsappTo", { phone: sale.customerPhone ?? "" })
                : t("shareWhatsapp")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void share()}
              data-testid="share-other"
            >
              <Share2 aria-hidden />
              {t("shareOther")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        button
      )}
      <ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title={t("shareTitle")}
      >
        <div className="flex flex-col gap-3" data-testid="share-dialog">
          <Textarea
            readOnly
            value={message}
            rows={10}
            className="font-mono text-xs"
            aria-label={t("shareTitle")}
            data-testid="share-text"
          />
          <p className="text-xs text-muted-foreground">{t("shareHint")}</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <Button
              variant="outline"
              onClick={() => void copy(message)}
              data-testid="share-copy"
            >
              <Copy aria-hidden />
              {t("shareCopy")}
            </Button>
            <Button asChild data-testid="share-whatsapp">
              <a href={whatsapp} target="_blank" rel="noopener noreferrer">
                <MessageCircle aria-hidden />
                {phone
                  ? t("shareWhatsappTo", { phone: sale.customerPhone ?? "" })
                  : t("shareWhatsapp")}
              </a>
            </Button>
          </div>
        </div>
      </ResponsiveDialog>
    </>
  );
}
