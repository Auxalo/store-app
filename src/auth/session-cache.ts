import type { BusinessType } from "@/lib/units";
import type { Role } from "./permissions";

/**
 * Last known signed-in profile, kept so the app can open offline.
 * Not a credential: it only lets the UI render; the server still authorizes everything.
 * (Phase 2 moves this into IndexedDB next to the offline PIN unlock data.)
 */
export interface CachedProfile {
  userId: string;
  name: string;
  username: string;
  role: Role;
  storeId: string;
  storeName?: string;
  /**
   * What kind of shop it is, as `/api/stores/current` last said. Only a fallback until the shop's
   * own `store.businessType` setting has synced to this device (see useBusinessType).
   */
  businessType?: BusinessType;
  cachedAt: number;
}

const KEY = "sa.profile";

export function readProfile(): CachedProfile | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as CachedProfile) : null;
  } catch {
    return null;
  }
}

/** The business type the last known profile cached (absent until the store was asked once). */
export function cachedBusinessType(): BusinessType | undefined {
  return readProfile()?.businessType;
}

/**
 * Keeps the cached business type in step with the shop's own setting once that is on the device,
 * so the next start (before the setting is read) does not open as the kind of shop it used to be.
 */
export function rememberBusinessType(businessType: BusinessType): void {
  const profile = readProfile();
  if (profile && profile.businessType !== businessType)
    writeProfile({ ...profile, businessType });
}

export function writeProfile(profile: CachedProfile): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(profile));
  } catch {
    /* storage unavailable: the app still works while signed in */
  }
}

export function clearProfile(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
