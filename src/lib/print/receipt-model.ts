import type { Sale, SaleItem } from "@/db/local/types";
import type { ReceiptExchange } from "@/features/pharmacy/core/receipt";
import type { createFormat } from "@/lib/format";
import { itemCount, saleStanding } from "@/lib/sale-math";
import { receiptTaxLine } from "@/lib/tax";
import type { ReceiptModel } from "./receipt-layout";

type Translate = (key: string, values?: Record<string, string>) => string;

export interface ReceiptModelInput {
  sale: Sale;
  items: SaleItem[];
  storeName: string;
  profile: { name: string; address: string; phone: string };
  /** The shop's own thank-you line, or "" for the default. */
  footer: string;
  /** Words from the "receipt" namespace. */
  t: Translate;
  /** Unit and payment-method names. */
  tu: (unit: string) => string;
  tp: (method: string) => string;
  f: ReturnType<typeof createFormat>;
  /** A pharmacy's lines (licence and pharmacist under the name, a batch line per item); see usePharmacyReceipt. */
  pharmacy?: {
    header: (sale: { createdAt: string }) => string[];
    batchLine: (item: SaleItem) => string | null;
    /** Notes under a line (its substitution note, the antibiotic course note). */
    lineNotes?: (item: SaleItem) => string[];
    /** An exchange's goods and difference, the patient's name and the signature line at the bottom. */
    footer?: (
      items: SaleItem[],
      patientName?: string,
      exchange?: ReceiptExchange,
    ) => string[];
  };
  /** The patient's name the sale's prescription captured (see rxPatientName). */
  patientName?: string;
  /** The exchange it was made in (see useReceiptExchange). */
  exchange?: ReceiptExchange;
}

/**
 * Whether a receipt says "All prices include VAT": a sale priced from printed MRPs (which include
 * VAT), with its tax inside the prices. Read from the sale itself, never from what kind of shop it
 * is now, so an old receipt reads the same after a switch and never contradicts its own tax line.
 */
export const saysPricesIncludeVat = (
  sale: Pick<Sale, "taxInclusive">,
  items: ReadonlyArray<Pick<SaleItem, "priceRef">>,
) => sale.taxInclusive !== false && items.some((item) => !!item.priceRef);

/**
 * One line's quantity and price as every receipt reads it: "2 strip × ৳151.66", with the line's own
 * discount after it ("− ৳7.58") when it has one, so the line adds up to its amount.
 */
export function receiptLineDetail(
  item: Pick<SaleItem, "qty" | "unit" | "unitPrice" | "discount">,
  tu: (unit: string) => string,
  f: Pick<ReturnType<typeof createFormat>, "qty" | "money">,
): string {
  return `${f.qty(item.qty)} ${tu(item.unit)} × ${f.money(item.unitPrice)}${
    item.discount > 0 ? ` − ${f.money(item.discount)}` : ""
  }`;
}

/**
 * What the printed receipt says, as rows of plain text: the same content as the paper receipt on
 * screen (src/components/pos/receipt.tsx), in the current language.
 */
export function buildReceiptModel(input: ReceiptModelInput): ReceiptModel {
  const { sale, items, t, tu, tp, f } = input;
  const money = (n: number) => f.money(n, "always");
  const header = [input.profile.name || input.storeName];
  if (input.profile.address) header.push(input.profile.address);
  if (input.profile.phone) header.push(input.profile.phone);
  if (input.pharmacy) header.push(...input.pharmacy.header(sale));

  const meta = [
    `${t("invoice")}: ${sale.invoiceNo}`,
    `${t("date")}: ${f.dateTime(sale.createdAt)}`,
  ];
  if (sale.customerName) meta.push(`${t("customer")}: ${sale.customerName}`);
  meta.push(`${t("itemCount")}: ${f.integer(itemCount(items))}`);

  const totals: ReceiptModel["totals"] = [
    { label: t("subtotal"), value: money(sale.subtotal) },
  ];
  if (sale.discount > 0)
    totals.push({ label: t("discount"), value: `− ${money(sale.discount)}` });
  // One tax line: "IVA €1,73" (all rates together, no percentages).
  const taxLine = receiptTaxLine(sale, t("tax"));
  const taxRows = taxLine
    ? [{ label: taxLine.label, value: money(taxLine.amount) }]
    : [];
  if (sale.taxInclusive === false) totals.push(...taxRows);
  totals.push({ label: t("total"), value: money(sale.total), bold: true });
  if (sale.taxInclusive !== false) totals.push(...taxRows);
  if ((sale.creditUsed ?? 0) > 0)
    totals.push({
      label: t("paidFromCredit"),
      value: money(sale.creditUsed ?? 0),
    });
  if ((sale.tendered ?? 0) > sale.paid)
    totals.push({ label: t("received"), value: money(sale.tendered ?? 0) });
  totals.push({ label: t("paid"), value: money(sale.paid) });
  if ((sale.toAccount ?? 0) > 0)
    totals.push({ label: t("toAccount"), value: money(sale.toAccount ?? 0) });
  const change = (sale.tendered ?? 0) - sale.paid - (sale.toAccount ?? 0);
  if (change > 0) totals.push({ label: t("change"), value: money(change) });
  if (sale.due > 0)
    totals.push({ label: t("due"), value: money(sale.due), bold: true });
  totals.push({ label: t("method"), value: tp(sale.paymentMethod) });

  const standing: ReceiptModel["standing"] = [];
  if (sale.customerId) {
    const { before, after } = saleStanding(sale);
    if (before > 0)
      standing.push({ label: t("previousDue"), value: money(before) });
    if (before > 0 && after >= 0)
      standing.push({
        label: t("totalDue"),
        value: money(after),
        bold: true,
      });
    if (after < 0)
      standing.push({ label: t("advance"), value: money(-after), bold: true });
  }

  const extraLines =
    input.pharmacy?.footer?.(items, input.patientName, input.exchange) ?? [];

  return {
    header,
    cancelled: sale.status === "voided" ? t("cancelled") : undefined,
    meta,
    items: items.map((item) => {
      const batch = input.pharmacy?.batchLine(item);
      const notes = input.pharmacy?.lineNotes?.(item) ?? [];
      return {
        name: item.productName,
        detail: receiptLineDetail(item, tu, f),
        amount: money(item.lineTotal),
        ...(batch ? { batch } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      };
    }),
    totals,
    standing,
    ...(extraLines.length > 0 ? { extra: extraLines } : {}),
    ...(saysPricesIncludeVat(sale, items)
      ? { note: t("pricesIncludeVat") }
      : {}),
    footer: input.footer || t("thanks"),
  };
}
