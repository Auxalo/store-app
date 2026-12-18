"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { useFormat } from "@/i18n/use-format";

/**
 * "৫ দিন পরে পরিশোধ" / "আজ পরিশোধের দিন" / "৩ দিন পেরিয়ে গেছে": how a purchase's pay-by date
 * stands, from its days until due (src/lib/purchase-math.ts daysUntilDue). "" without one.
 */
export function useDueText(): (days: number | null | undefined) => string {
  const t = useTranslations("purchases");
  const f = useFormat();
  return useCallback(
    (days) => {
      if (days === null || days === undefined) return "";
      if (days < 0)
        return t("overdueBy", { count: -days, n: f.integer(-days) });
      if (days === 0) return t("dueToday");
      return t("dueIn", { count: days, n: f.integer(days) });
    },
    [t, f],
  );
}
