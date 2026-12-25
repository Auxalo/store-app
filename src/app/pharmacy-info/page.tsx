import type { Metadata } from "next";
import { PharmacyInfo } from "@/components/marketing/pharmacy-info";

export const metadata: Metadata = {
  title: { absolute: "Trade Hishab Pharmacy | ফার্মেসি হিসাব" },
  description:
    "Pharmacy management that works offline: medicines by tablet, strip and box, batches and expiry, purchases, registers and dues.",
};

/** What the pharmacy app does: a public, static page on its own path (never "/", plan §3.4). */
export default function Page() {
  return <PharmacyInfo />;
}
