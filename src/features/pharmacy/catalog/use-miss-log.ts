"use client";

import { useLiveQuery } from "dexie-react-hooks";
import type { CatalogMiss } from "@/lib/catalog-miss-log";
import { getCatalogDb } from "./db";
import { readCatalogMisses } from "./miss-log";

/** The medicine searches that found nothing on this device, newest first (undefined: loading). */
export const useCatalogMisses = (enabled = true): CatalogMiss[] | undefined =>
  useLiveQuery(
    async () => (enabled ? readCatalogMisses(getCatalogDb()) : undefined),
    [enabled],
  );
