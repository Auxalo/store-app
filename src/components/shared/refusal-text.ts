"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { refusalCode } from "@/components/returns/void-reason";
import { isOffline } from "@/data/errors";

/**
 * What to tell the person when a command was refused: the server's reason (online, e.g.
 * "UNIT_LOCKED") or the device's (offline, e.g. "CONFLICT:pharmacyNeedsTaka" or "CONFLICT:packWhole",
 * which reuse the form messages), else a general "something went wrong".
 */
export function useRefusalText() {
  const reasons = useTranslations("sync.reasons");
  const validation = useTranslations("validation");
  const common = useTranslations("common");
  return useCallback(
    (error: unknown): string => {
      if (isOffline(error)) return common("noInternetSaving");
      const code = refusalCode(error);
      if (reasons.has(code as never)) return reasons(code as never);
      if (validation.has(code as never)) return validation(code as never);
      return common("somethingWrong");
    },
    [reasons, validation, common],
  );
}
