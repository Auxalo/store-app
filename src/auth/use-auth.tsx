"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { needPharmacyTexts } from "@/i18n/pharmacy-texts";
import { businessTypeOf } from "@/lib/business-type";
import { authClient } from "./client";
import { isRole } from "./permissions";
import { savePharmacyFiles } from "./pharmacy-files";
import {
  type CachedProfile,
  clearProfile,
  readProfile,
  writeProfile,
} from "./session-cache";

export type AuthState =
  | { status: "loading"; profile: null }
  | { status: "unauthenticated"; profile: null }
  | { status: "authenticated"; profile: CachedProfile; offline: boolean };

/**
 * Session state that survives being offline: a live server session wins, but if the
 * server cannot be reached we fall back to the last known profile on this device.
 */
export function useAuth(): AuthState {
  const { data, isPending, error } = authClient.useSession();
  // localStorage is read after mount so server HTML and the first client render agree.
  const [cached, setCached] = useState<CachedProfile | null | undefined>(
    undefined,
  );
  useEffect(() => setCached(readProfile()), []);

  const user = data?.user;
  const live = useMemo<CachedProfile | null>(() => {
    if (!user || !isRole(user.role)) return null;
    return {
      userId: user.id,
      name: user.name,
      username: user.username ?? "",
      role: user.role,
      storeId: user.storeId,
      // The store's name, and its type when the cache is for this same store (else asked below).
      ...storeFacts(readProfile(), user.storeId),
      cachedAt: Date.now(),
    };
  }, [user]);

  const liveKey = live ? `${live.userId}:${live.role}:${live.storeId}` : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on identity, not the object
  useEffect(() => {
    if (!live) return;
    writeProfile(live);
    if (live.storeName && live.businessType) return;
    fetch("/api/stores/current")
      .then((r) => (r.ok ? r.json() : null))
      .then((store: { name?: string; businessType?: unknown } | null) => {
        if (!store) return;
        // A store that never chose is a retail shop (and so is an older server that does not say).
        const businessType = businessTypeOf(store.businessType);
        writeProfile({
          ...live,
          ...(store.name ? { storeName: store.name } : {}),
          businessType,
        });
        if (businessType === "pharmacy") preparePharmacy();
      })
      .catch(() => {});
  }, [liveKey]);

  // A pharmacy shop keeps its screens and the medicine catalog on the device: checked after login (a
  // grocery shop never loads the catalog code, let alone downloads anything).
  const pharmacy =
    (live?.businessType ?? (live ? undefined : cached?.businessType)) ===
    "pharmacy";
  useEffect(() => {
    if (pharmacy) preparePharmacy();
  }, [pharmacy]);

  const unreachable =
    !!error || (typeof navigator !== "undefined" && !navigator.onLine);

  if (live) return { status: "authenticated", profile: live, offline: false };
  if (cached === undefined) return { status: "loading", profile: null };
  if (isPending) {
    return cached
      ? { status: "authenticated", profile: cached, offline: false }
      : { status: "loading", profile: null };
  }
  if (cached && unreachable)
    return { status: "authenticated", profile: cached, offline: true };
  return { status: "unauthenticated", profile: null };
}

/**
 * What a pharmacy shop needs besides the app: its texts, its screens (the service worker saves them)
 * and the medicine catalog (checked, and if needed downloaded, at the next quiet moment).
 */
export function preparePharmacy() {
  needPharmacyTexts();
  savePharmacyFiles();
  void import("@/features/pharmacy/catalog/sync")
    .then((m) => m.scheduleCatalogSync())
    .catch(() => {});
}

/** The store's name from the last profile, and its type when that profile was for this store. */
function storeFacts(
  cached: CachedProfile | null,
  storeId: string,
): Pick<CachedProfile, "storeName" | "businessType"> {
  if (!cached) return {};
  const facts: Pick<CachedProfile, "storeName" | "businessType"> = {
    storeName: cached.storeName,
  };
  if (cached.storeId === storeId && cached.businessType)
    facts.businessType = cached.businessType;
  return facts;
}

const ProfileContext = createContext<CachedProfile | null>(null);

export function ProfileProvider({
  profile,
  children,
}: {
  profile: CachedProfile;
  children: ReactNode;
}) {
  return (
    <ProfileContext.Provider value={profile}>
      {children}
    </ProfileContext.Provider>
  );
}

export function useProfile(): CachedProfile {
  const profile = useContext(ProfileContext);
  if (!profile) throw new Error("useProfile must be used inside <AuthGate>");
  return profile;
}

/**
 * Ends the session on the server, then forgets this device's copy. Returns false when the server
 * refused: the session is then still alive, so going to the sign-in page would only bounce the
 * person straight back in. The caller says so instead of pretending.
 */
export async function signOut(
  options: { keepData?: boolean } = {},
): Promise<boolean> {
  // The server forgets who was working (the PIN person's cookie lasts 12 hours otherwise).
  await fetch("/api/actor/lock", { method: "POST" }).catch(() => undefined);
  try {
    const { error } = await authClient.signOut();
    if (error?.status) return false;
  } catch {
    /* offline: still clear this device */
  }
  clearProfile();
  // The shop's data leaves with the person, so the next one to sign in sees nothing of it. (Only
  // kept when it belongs to a shop that still has to send it: see StoreGate.)
  // (Loaded only here, so the sign-in page does not carry the device database code.)
  if (!options.keepData) {
    const [{ getLocalDb }, { clearShopData }] = await Promise.all([
      import("@/db/local/db"),
      import("@/db/local/wipe"),
    ]);
    await clearShopData(getLocalDb()).catch(() => undefined);
  }
  return true;
}
