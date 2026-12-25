import type { Role } from "@/auth/permissions";
import { rxReuseOnDevice } from "@/commands/local/sales";
import { getLocalDb } from "@/db/local/db";
import {
  PHARMACY_POLICY_SETTING_KEY,
  PHARMACY_PROFILE_SETTING_KEY,
  type PharmacyGate,
  pharmacyGateOf,
} from "@/lib/business-type";
import {
  allowedDiscountBp,
  type CapResult,
  capApplies,
  capCheck,
} from "@/lib/discount-cap";
import {
  type RxBlock,
  type RxLine,
  type RxNeed,
  rxBlockIsEmpty,
  rxKeyOf,
  rxNeed,
  rxProblems,
  rxReuseVerdict,
  rxSheetAnswered,
} from "@/lib/rx";
import type { CartLine } from "@/stores/cart";
import type { CounterMedicine } from "@/stores/counter-ui";
import { loadCartMedicines } from "./medicines";

/**
 * The pharmacy's own checks when Complete is pressed (plan §8.4, §8.5), before the sale is sent:
 * the Rx sheet (an `ask` / `require` class, a psychotropic, the narcotic gate, a reused
 * prescription), then the cashier's discount cap. The device's `sale.create` and online `prepare`
 * check the same again; this only asks the right question first.
 */

/** The pharmacy policy and licence as saved on this device (settings are kept here in both modes). */
export async function deviceGate(): Promise<PharmacyGate> {
  const db = getLocalDb();
  const [policy, profile] = await Promise.all([
    db.settings.get(PHARMACY_POLICY_SETTING_KEY),
    db.settings.get(PHARMACY_PROFILE_SETTING_KEY),
  ]);
  return pharmacyGateOf(policy?.value, profile?.value);
}

/** The prescription as the sale sends it: none when nothing was filled in. */
export const rxToSend = (rx: RxBlock | null | undefined) =>
  rx && !rxBlockIsEmpty(rx) ? rx : undefined;

/** The cart lines as the prescription rules read them. */
export const rxLinesOf = (
  lines: readonly Pick<CartLine, "productId">[],
  medicines: ReadonlyMap<string, CounterMedicine>,
): RxLine[] =>
  lines.map((l) => ({ ph: medicines.get(l.productId)?.ph ?? null }));

/**
 * What the cashier confirmed in the Rx sheet: the prescription as it was and the classes it was
 * for. The sheet is not asked again for the same (a changed prescription or cart asks again).
 */
export const rxConfirmKey = (rx: RxBlock | null | undefined, need: RxNeed) =>
  JSON.stringify([rxToSend(rx) ?? null, need.kinds]);

/**
 * Whether this prescription was used on another live sale, and what that means for this bill
 * (src/lib/rx.ts rxReuseVerdict): offline from this device's records, online from the shop's (the
 * server's answer; it holds every device's). Online and unreachable: "ok" (the server checks a
 * narcotic again when the sale is sent).
 */
export async function rxReuse(
  mode: "online" | "offline",
  rx: RxBlock | null | undefined,
  need: Pick<RxNeed, "narcotic" | "psychotropic">,
): Promise<"ok" | "warn" | "block"> {
  if (!need.narcotic && !need.psychotropic) return "ok";
  if (mode === "offline") return rxReuseOnDevice(getLocalDb(), rx, need);
  const key = rxKeyOf(rx);
  if (!key) return "ok";
  try {
    const res = await fetch(
      `/api/pharmacy/rx-reuse?key=${encodeURIComponent(key)}`,
      { cache: "no-store" },
    );
    if (!res.ok) return "ok";
    const { used } = (await res.json()) as { used?: boolean };
    return rxReuseVerdict(need, used === true, rx?.repeat);
  } catch {
    return "ok";
  }
}

/** The cart's cap check (cashier only): what was given against what may be. */
export function cartCap(
  lines: readonly CartLine[],
  billDiscount: number,
  gate: Pick<PharmacyGate, "cashierMaxDiscountBp" | "defaultDiscountBp">,
  customerBp: number | null,
): CapResult {
  const allowed = allowedDiscountBp({
    cashierMaxDiscountBp: gate.cashierMaxDiscountBp,
    defaultDiscountBp: gate.defaultDiscountBp,
    customerBp,
  });
  // A clearance a manager put on the batches is policy, not the cashier's own discount.
  return capCheck(
    lines.map((l) => (l.clearanceBp ? { ...l, exemptBp: l.clearanceBp } : l)),
    billDiscount,
    allowed,
  );
}

export type PharmacyCheck =
  | { ok: true; rx?: RxBlock }
  | { ok: false; pending: { kind: "rx"; need: RxNeed } }
  | { ok: false; pending: { kind: "cap"; given: number; limit: number } };

export async function pharmacyCompleteCheck(input: {
  lines: readonly CartLine[];
  rx: RxBlock | null | undefined;
  billDiscount: number;
  role: Role | undefined;
  mode: "online" | "offline";
  customerBp: number | null;
  /** rxConfirmKey of what the cashier last confirmed in the sheet. */
  confirmed: string | null;
}): Promise<PharmacyCheck> {
  const gate = await deviceGate();
  const ids = [...new Set(input.lines.map((l) => l.productId))];
  const medicines = await loadCartMedicines(ids, input.mode);
  const rx = rxToSend(input.rx);
  const need = rxNeed(rxLinesOf(input.lines, medicines), gate.rx);

  if (need.level !== null || need.psychotropic) {
    const problems = rxProblems(need, rx, gate);
    // Reuse: offline against this device's records, online against the shop's (the server).
    const reuse = rx ? await rxReuse(input.mode, rx, need) : "ok";
    // The sheet asks once (a prescription already filled in at the cart, or an `ask` bill that
    // already says why there is none, needs no second look), and again for a reused prescription.
    const asked =
      ((need.sheet && !rxSheetAnswered(need, rx)) || reuse === "warn") &&
      input.confirmed !== rxConfirmKey(rx, need);
    if (problems.length > 0 || reuse === "block" || asked)
      return { ok: false, pending: { kind: "rx", need } };
  }

  if (capApplies(input.role)) {
    const cap = cartCap(
      input.lines,
      input.billDiscount,
      gate,
      input.customerBp,
    );
    if (!cap.ok)
      return {
        ok: false,
        pending: { kind: "cap", given: cap.given, limit: cap.limit },
      };
  }
  return { ok: true, ...(rx ? { rx } : {}) };
}
