import { create } from "zustand";
import { cachedBusinessType } from "@/auth/session-cache";
import { isPharmacyHost } from "@/config/brand";

/**
 * Whether this page needs the pharmacy's texts (src/i18n/messages.ts). Known at the start for a
 * device of a pharmacy (its cached profile), on the pharmacy address and on the pharmacy's own
 * pages; else asked for when the server says the shop is a pharmacy (src/auth/use-auth.tsx), and by
 * the first pharmacy text a screen wants to show (I18nProvider). Never taken back: the texts stay
 * until the page is opened again.
 */
export const usePharmacyTexts = create<{ needed: boolean }>()(() => ({
  needed:
    cachedBusinessType() === "pharmacy" ||
    isPharmacyHost(globalThis.location?.hostname) ||
    (globalThis.location?.pathname ?? "").startsWith("/pharmacy"),
}));

/** The shop is a pharmacy: load its texts too (nothing happens when they are there). */
export function needPharmacyTexts(): void {
  if (!usePharmacyTexts.getState().needed)
    usePharmacyTexts.setState({ needed: true });
}
