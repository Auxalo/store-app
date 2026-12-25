// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { useDataModeStore } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import bn from "@/i18n/messages/bn.json";
import { BUSINESS_TYPE_SETTING_KEY } from "@/lib/business-type";
import type { LabelInput } from "@/lib/labels/label-layout";
import { usePreferences } from "@/stores/preferences";
import {
  usePrintLabels,
  useShelfDetail,
  useShelfLineSwitch,
} from "../use-labels";

/** The "এমআরপি … · মেয়াদ …" line on a label: a pharmacy's choice, and the same on screen and paper. */

const drawn = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/labels/render-label", () => ({
  FINE_SCALE: 4,
  renderLabel: async (input: unknown) => {
    drawn.push(input);
    return { ok: true, src: "data:," };
  },
  drawLabel: async () => ({ ok: false, problem: "EMPTY" }),
}));
vi.mock("@/lib/print/print-window", () => ({
  MAX_LABELS_PER_PRINT: 1000,
  printLabelSheetsInWindow: async () => 1,
  printLabelStripInWindow: async () => 1,
  printLabelsInWindow: async () => 1,
}));
vi.mock("@/auth/use-auth", () => ({
  useProfile: () => ({ role: "owner", storeName: "Lazz" }),
}));

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <NextIntlClientProvider locale="bn" messages={bn} timeZone="Asia/Dhaka">
      {children}
    </NextIntlClientProvider>
  </QueryClientProvider>
);
const napa = {
  id: "p1",
  name: "Napa 500",
  barcode: "8941100501234",
  sellingPrice: 150,
  mrp: 45500,
  mrpPer: 10,
  trackBatch: true,
};
const line = "এমআরপি ৳৪৫৫ · মেয়াদ ০৭/৯৮";

const shopIs = (value: string) =>
  getLocalDb().settings.put({
    id: BUSINESS_TYPE_SETTING_KEY,
    key: BUSINESS_TYPE_SETTING_KEY,
    value,
  } as never);

beforeEach(async () => {
  drawn.length = 0;
  localStorage.clear();
  useDataModeStore.getState().set("offline");
  await getLocalDb().batches.put({
    id: "b1",
    productId: "p1",
    expiry: "2098-07-31",
    qty: 1000,
    status: "active",
  } as never);
});

const use = () =>
  renderHook(
    () => ({
      shelf: useShelfLineSwitch(),
      detail: useShelfDetail(napa),
      ...usePrintLabels(),
    }),
    { wrapper },
  );

it("a pharmacy that switches it on gets it on screen and on the printed label", async () => {
  await shopIs("pharmacy");
  const { result } = use();
  await waitFor(() => expect(result.current.shelf?.[0]).toBe(false));
  expect(result.current.detail).toBeUndefined();
  await act(() => result.current.print([{ product: napa, copies: 1 }]));
  expect((drawn[0] as LabelInput).detail).toBeUndefined();

  act(() => result.current.shelf?.[1](true));
  await waitFor(() => expect(result.current.detail).toBe(line));
  await act(() => result.current.print([{ product: napa, copies: 1 }]));
  expect((drawn[1] as LabelInput).detail).toBe(line);
});

it("a grocery never has it, whatever this device chose before", async () => {
  await shopIs("retail");
  usePreferences.getState().setLabelShowShelf(true);
  const { result } = use();
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(result.current.shelf).toBeNull();
  expect(result.current.detail).toBeUndefined();
  await act(() => result.current.print([{ product: napa, copies: 1 }]));
  expect((drawn[0] as LabelInput).detail).toBeUndefined();
});
