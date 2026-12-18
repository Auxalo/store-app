import type { PharmacyProfile } from "./business-type";
import { addDays, daysLeft } from "./expiry";

/**
 * Licence and pharmacist reminders on the pharmacy dashboard (plan §11): a licence is renewed
 * every 2 years and should be 90 days before it runs out; a change of pharmacist must be reported
 * to DGDA within 7 days. Dates are "YYYY-MM-DD" in the store's time zone (today: expiry.ts todayYmd).
 */

/** Days before a licence's expiry at which the dashboard starts warning, then warns harder. */
export const LICENCE_REMINDER_DAYS = [90, 60, 30, 7] as const;
export type LicenceStage = (typeof LICENCE_REMINDER_DAYS)[number] | "expired";

/** Days within which a change of pharmacist is reported to DGDA. */
export const PHARMACIST_REPORT_DAYS = 7;

export type LicenceKind = "drug" | "dnc";

export interface LicenceReminder {
  licence: LicenceKind;
  /** The licence's expiry date. */
  expiry: string;
  /** Days from today until it runs out (negative: it already has). */
  daysLeft: number;
  /** The nearest threshold it is within (90, 60, 30, 7), or "expired". */
  stage: LicenceStage;
}

/** The stage of a licence `left` days from expiry, or null when no reminder is due yet. */
export function licenceStage(left: number): LicenceStage | null {
  if (left < 0) return "expired";
  let stage: LicenceStage | null = null;
  for (const d of LICENCE_REMINDER_DAYS) if (left <= d) stage = d;
  return stage;
}

/**
 * The licences that need attention: within 90 days of expiry, or expired. The drug licence first,
 * then the DNC (narcotics) licence; a licence without an expiry date never reminds.
 */
export function licenceReminders(
  profile: Pick<PharmacyProfile, "drugLicenceExpiry" | "dncLicenceExpiry">,
  today: string,
): LicenceReminder[] {
  const out: LicenceReminder[] = [];
  const check = (licence: LicenceKind, expiry: string | null | undefined) => {
    if (!expiry) return;
    const left = daysLeft(expiry, today);
    const stage = licenceStage(left);
    if (stage !== null) out.push({ licence, expiry, daysLeft: left, stage });
  };
  check("drug", profile.drugLicenceExpiry);
  check("dnc", profile.dncLicenceExpiry);
  return out;
}

export interface PharmacistChangeNotice {
  name: string;
  change: "joined" | "left";
  /** The day of the change. */
  date: string;
  /** The last day to tell DGDA ("৭ দিনের মধ্যে DGDA-কে জানান"). */
  reportBy: string;
  /** Days left until then (0: today is the last day). */
  daysLeft: number;
}

/**
 * Pharmacists who joined or left within the last 7 days (today included): each needs reporting to
 * DGDA by `reportBy`. A date in the future is not a change yet.
 */
export function pharmacistChangeNotices(
  profile: Pick<PharmacyProfile, "pharmacists">,
  today: string,
): PharmacistChangeNotice[] {
  const out: PharmacistChangeNotice[] = [];
  const check = (
    name: string,
    change: "joined" | "left",
    date: string | null | undefined,
  ) => {
    if (!date || date > today) return;
    const reportBy = addDays(date, PHARMACIST_REPORT_DAYS);
    const left = daysLeft(reportBy, today);
    if (left >= 0) out.push({ name, change, date, reportBy, daysLeft: left });
  };
  for (const p of profile.pharmacists) {
    check(p.name, "joined", p.from);
    check(p.name, "left", p.to);
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
