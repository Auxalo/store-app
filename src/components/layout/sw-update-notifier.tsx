"use client";

import { useSerwist } from "@serwist/turbopack/react";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { toast } from "sonner";

/**
 * Offers a refresh when a new service worker is waiting. The user decides when to apply it,
 * so an update never reloads the page in the middle of a sale.
 *
 * The library says "waiting" once, right after it registers. This is mounted later (the texts load
 * first, src/i18n/provider.tsx), so it also looks for a worker that is waiting already. The toast
 * has one id: found both ways, it shows once.
 */
export function SwUpdateNotifier() {
  const t = useTranslations("pwa");
  const { serwist } = useSerwist();

  useEffect(() => {
    if (!serwist) return;
    const onWaiting = () => {
      toast(t("updateAvailable"), {
        id: "sw-update",
        duration: Number.POSITIVE_INFINITY,
        action: {
          label: t("update"),
          onClick: () => {
            serwist.addEventListener("controlling", () =>
              window.location.reload(),
            );
            serwist.messageSkipWaiting();
          },
        },
      });
    };
    serwist.addEventListener("waiting", onWaiting);
    let live = true;
    navigator.serviceWorker
      .getRegistration()
      .then((registration) => {
        if (live && registration?.waiting) onWaiting();
      })
      .catch(() => undefined);
    return () => {
      live = false;
      serwist.removeEventListener("waiting", onWaiting);
    };
  }, [serwist, t]);

  return null;
}
