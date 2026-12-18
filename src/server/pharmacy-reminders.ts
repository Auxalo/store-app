import type { Db } from "mongodb";
import {
  PHARMACY_PROFILE_SETTING_KEY,
  pharmacyProfileOf,
} from "@/lib/business-type";
import { todayYmd } from "@/lib/expiry";
import {
  type LicenceReminder,
  licenceReminders,
  type PharmacistChangeNotice,
  pharmacistChangeNotices,
} from "@/lib/licence-reminders";
import { shopGate } from "./shop-status";

/** The pharmacy's dashboard reminders (plan §11): licences near expiry, pharmacist changes to report. */
export interface PharmacyReminders {
  licences: LicenceReminder[];
  pharmacists: PharmacistChangeNotice[];
}

/**
 * The reminders for a shop's dashboard (online mode; the device works them out from its own copy of
 * `pharmacy.profile` with the same functions). Null for a shop that is not a pharmacy: that is
 * known from the cached shop gate, so a grocery dashboard reads nothing more. A pharmacy reads its
 * profile (one record). `now` is for tests.
 */
export async function pharmacyReminders(
  db: Db,
  storeId: string,
  timeZone: string,
  now = Date.now(),
): Promise<PharmacyReminders | null> {
  const gate = await shopGate(db, storeId);
  if (!gate.pharmacy) return null;
  const stored = await db
    .collection<{ _id: string; value?: unknown; deletedAt?: string | null }>(
      "settings",
    )
    .findOne(
      { _id: `${storeId}:${PHARMACY_PROFILE_SETTING_KEY}`, deletedAt: null },
      { projection: { value: 1 } },
    );
  const profile = pharmacyProfileOf(stored?.value);
  const today = todayYmd(timeZone, now);
  return {
    licences: licenceReminders(profile, today),
    pharmacists: pharmacistChangeNotices(profile, today),
  };
}
