import {
  type PharmacyPolicy,
  type PharmacyProfile,
  pharmacistOn,
} from "@/lib/business-type";
import { formatExpiry, todayYmd } from "@/lib/expiry";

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
  words: PharmacyReceiptWords,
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
