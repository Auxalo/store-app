"use client";

import { useTranslations } from "next-intl";
import { type ComponentType, useEffect } from "react";
import { toast } from "sonner";

/**
 * In place of a pharmacy part whose script could not be loaded: nothing, and one notice for the
 * whole screen. The rest of the screen goes on working.
 */
export function MissingPart() {
  const t = useTranslations("common");
  useEffect(() => {
    toast.warning(t("partMissing"), {
      id: "part-missing",
      duration: Number.POSITIVE_INFINITY,
      action: { label: t("reload"), onClick: () => window.location.reload() },
    });
  }, [t]);
  return null;
}

/**
 * For the pharmacy parts of screens every shop has (`dynamic(() => lazyPart(import(…)))`). A device
 * that learns by a sync that its shop is now a pharmacy, and loses the signal before the pharmacy's
 * files are saved (src/auth/pharmacy-files.ts), does not have their scripts: without this the failed
 * load would take the whole counter down.
 */
export function lazyPart<P>(
  part: Promise<ComponentType<P>>,
): Promise<ComponentType<P>> {
  return part.catch((error: unknown) => {
    console.warn("A part of the screen could not be loaded:", error);
    return MissingPart;
  });
}
