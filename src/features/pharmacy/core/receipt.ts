import {
  type PharmacyPolicy,
  type PharmacyProfile,
  pharmacistOn,
} from "@/lib/business-type";
import { exchangeNet } from "@/lib/counter-returns";
import { formatExpiry, todayYmd } from "@/lib/expiry";
import { returnSplit } from "@/lib/refund";

/**
 * What a pharmacy adds to a receipt (plan §8.6), as plain text: the drug licence and the
 * pharmacist on duty under the shop's name, and under each line the batch and its expiry. Pure, so
 * the printed receipt, the one on screen and the shared text all say the same.
 *
 * Batch numbers, licence and registration numbers are printed exactly as typed (their digits are
 * never turned into Bangla digits); the expiry follows the language like any date.
 */

export interface PharmacyReceiptWords {
  /** "ড্রাগ লাইসেন্স নং" */
  licence: string;
  /** "ফার্মাসিস্ট" */
  pharmacist: string;
  /** "রেজি. নং" */
  regNo: string;
  /** "গ্রেড" */
  grade: string;
  /** "BIN" */
  bin: string;
  /** "ব্যাচ" */
  batch: string;
  /** "মেয়াদ" */
  expiry: string;
}

/** The shop's day a sale was made ("YYYY-MM-DD"), for the pharmacist on duty that day. */
export const saleDay = (createdAt: string, timeZone: string) =>
  todayYmd(timeZone, Date.parse(createdAt) || Date.now());

/**
 * The lines under the shop's name: the drug licence no., the pharmacist on duty that day (name,
 * registration no. and grade) and the BIN, each only when it is set.
 */
export function pharmacyReceiptHeader(
  profile: PharmacyProfile,
  day: string,
  words: Omit<PharmacyReceiptWords, "batch" | "expiry">,
): string[] {
  const lines: string[] = [];
  if (profile.drugLicenceNo.trim())
    lines.push(`${words.licence}: ${profile.drugLicenceNo.trim()}`);
  const on = pharmacistOn(profile, day);
  if (on) {
    const parts = [`${words.pharmacist}: ${on.name}`];
    if (on.regNo.trim()) parts.push(`${words.regNo} ${on.regNo.trim()}`);
    parts.push(`${words.grade} ${on.grade}`);
    lines.push(parts.join(" · "));
  }
  if (profile.binNo.trim()) lines.push(`${words.bin}: ${profile.binNo.trim()}`);
  return lines;
}

/** What a sale line keeps of the batches it came from. */
interface LineBatch {
  batchId: string | null;
  batchNo?: string;
  expiry?: string;
}

/**
 * The second line of a receipt line: "ব্যাচ BX2307A · মেয়াদ ০৭/২৭", one part per batch it came
 * from ("; " between them). Null for a line from no batch (every grocery line, and stock that was
 * never entered in a batch). `digits` turns the expiry's digits into the language's.
 */
export function receiptBatchLine(
  batches: readonly LineBatch[] | undefined,
  words: Pick<PharmacyReceiptWords, "batch" | "expiry">,
  digits: (text: string) => string = (text) => text,
): string | null {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const b of batches ?? []) {
    if (b.batchId === null) continue;
    const no = (b.batchNo ?? "").trim();
    const exp = b.expiry ? formatExpiry(b.expiry) : "";
    if (!no && !exp) continue;
    const key = `${no}|${exp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(
      [
        no ? `${words.batch} ${no}` : "",
        exp ? `${words.expiry} ${digits(exp)}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

/** Whether the receipt shows batch lines: the shop's choice, never on 58 mm paper (no room). */
export const receiptShowsBatch = (
  policy: Pick<PharmacyPolicy, "receiptShowBatch">,
  paper: string,
) => policy.receiptShowBatch && paper !== "58mm";

/** The goods a sale was made in exchange for, as its receipt says it (plan §8.7). */
export interface ReceiptExchange {
  returnNo: string;
  /** What the goods that came back paid toward the sale (the return's cash part). */
  refund: number;
  /** What of their value went back to the customer's account instead (0: none). */
  credited?: number;
  /** What the sale was paid in all (the refund included). */
  paid: number;
}

/**
 * An exchange as its sale's receipt says it. Only what the return paid out went toward the new sale:
 * goods first bought with store credit put that part back on the account (src/lib/refund.ts).
 */
export function receiptExchangeOf(
  ret: { returnNo: string } & Parameters<typeof returnSplit>[0],
  salePaid: number,
): ReceiptExchange {
  const { cashBack, credited } = returnSplit(ret);
  return {
    returnNo: ret.returnNo,
    refund: cashBack,
    ...(credited > 0 ? { credited } : {}),
    paid: salePaid,
  };
}

/**
 * What an exchange's receipt adds: what came back, and the one difference that changed hands (the
 * sale itself is printed in full, as paid by the goods and the money together).
 */
export function receiptExchangeLines(
  exchange: ReceiptExchange,
  words: { returned: string; paid: string; given: string; credited: string },
  money: (amount: number) => string,
): string[] {
  const { customerPays, shopPays } = exchangeNet(
    exchange.refund,
    exchange.paid,
  );
  return [
    `${words.returned}: − ${money(exchange.refund)}`,
    ...(exchange.credited
      ? [`${words.credited}: ${money(exchange.credited)}`]
      : []),
    shopPays > 0
      ? `${words.given}: ${money(shopPays)}`
      : `${words.paid}: ${money(customerPays)}`,
  ];
}
