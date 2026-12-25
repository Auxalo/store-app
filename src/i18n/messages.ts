import type { AbstractIntlMessages } from "next-intl";
import type { Locale } from "./config";

/**
 * The app's texts, loaded by need: only the language in use, and the pharmacy's texts (as many as
 * half of everything else) only for a pharmacy. A phone on a slow line does not download the rest
 * at its first visit. The service worker saves every file of texts for every shop, the pharmacy's
 * too, so changing the language works offline (and so does a shop that was a pharmacy).
 */
export type Messages = typeof import("./messages/en.json") &
  Partial<typeof import("./messages/en.pharmacy.json")>;

const CORE: Record<Locale, () => Promise<{ default: AbstractIntlMessages }>> = {
  en: () => import("./messages/en.json"),
  bn: () => import("./messages/bn.json"),
};
const PHARMACY: typeof CORE = {
  en: () => import("./messages/en.pharmacy.json"),
  bn: () => import("./messages/bn.pharmacy.json"),
};

/** Texts ready to show, and what they are. */
export interface LoadedMessages {
  locale: Locale;
  pharmacy: boolean;
  messages: Messages;
}

const loaded = new Map<string, Promise<LoadedMessages>>();

/** The texts of a language, with the pharmacy's or without. Kept once loaded; a failure is not. */
export function loadMessages(
  locale: Locale,
  pharmacy: boolean,
): Promise<LoadedMessages> {
  const key = `${locale}:${pharmacy}`;
  const known = loaded.get(key);
  if (known) return known;
  const loading = Promise.all([
    CORE[locale](),
    pharmacy ? PHARMACY[locale]() : undefined,
  ]).then(([core, extra]) => ({
    locale,
    pharmacy,
    messages: { ...core.default, ...extra?.default } as unknown as Messages,
  }));
  loaded.set(key, loading);
  loading.catch(() => loaded.delete(key));
  return loading;
}
