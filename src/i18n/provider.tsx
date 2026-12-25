"use client";

import { NextIntlClientProvider } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { usePreferences } from "@/stores/preferences";
import { type LoadedMessages, loadMessages } from "./messages";
import { needPharmacyTexts, usePharmacyTexts } from "./pharmacy-texts";

// Asked for as soon as this script runs, not only when the first screen does.
if (typeof window !== "undefined")
  loadMessages(
    usePreferences.getState().locale,
    usePharmacyTexts.getState().needed,
  ).catch(() => undefined);

/** Texts that did not load are asked for again after this long, twice as long each time. */
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 60_000;

const isPharmacyText = (path: string) => /^pharmacy(Info)?(\.|$)/.test(path);

/**
 * The texts in the person's language. Nothing is shown until they are there (the pages are drawn on
 * the device only, see Providers); after that a change of language, or a shop that turns out to be a
 * pharmacy, keeps what is on the screen until the new texts have loaded (a load that fails is tried
 * again by itself, and at once when the connection comes back).
 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const locale = usePreferences((s) => s.locale);
  const timeZone = usePreferences((s) => s.timeZone);
  const pharmacy = usePharmacyTexts((s) => s.needed);
  const [shown, setShown] = useState<LoadedMessages | null>(null);
  const [failed, setFailed] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    let loading = false;
    let wait = RETRY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      loadMessages(locale, pharmacy).then(
        (texts) => {
          if (!live) return;
          stop();
          setShown(texts);
          setFailed(null);
        },
        (error) => {
          if (!live) return;
          loading = false;
          setFailed(error ?? new Error("texts not loaded"));
          timer = setTimeout(load, wait);
          wait = Math.min(wait * 2, RETRY_MAX_MS);
        },
      );
    };
    const stop = () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("online", load);
    };
    window.addEventListener("online", load);
    load();
    return stop;
  }, [locale, pharmacy]);

  const language = shown?.locale;
  useEffect(() => {
    if (language) document.documentElement.lang = language;
  }, [language]);

  // Nothing to show anything with: the bilingual "reload" page (src/app/global-error.tsx).
  if (!shown && failed) throw failed;
  if (!shown) return null;
  return (
    <NextIntlClientProvider
      locale={shown.locale}
      messages={shown.messages}
      timeZone={timeZone}
      // Shared parts of the counter prepare the pharmacy's texts in every shop and use them only in a
      // pharmacy, so without them that is no mistake to report. One that is really wanted (a shop
      // that has just become a pharmacy, or was one) is blank for the moment it takes to load them.
      onError={(error) => {
        // (The production build of the library does not say which text it was.)
        const about = error.originalMessage;
        if (shown.pharmacy || (about && !/`pharmacy(Info)?[.`]/.test(about)))
          console.error(error);
      }}
      getMessageFallback={({ namespace, key }) => {
        const path = [namespace, key].filter(Boolean).join(".");
        if (shown.pharmacy || !isPharmacyText(path)) return path;
        queueMicrotask(needPharmacyTexts);
        return "";
      }}
    >
      {children}
    </NextIntlClientProvider>
  );
}
