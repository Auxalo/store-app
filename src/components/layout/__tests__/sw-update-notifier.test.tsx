// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en.json";
import { SwUpdateNotifier } from "../sw-update-notifier";

/**
 * "A new version is ready": the library says a worker is waiting once, before this is mounted (the
 * texts load first), so a worker that waits already must be found too.
 */

const h = vi.hoisted(() => ({
  toast: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@serwist/turbopack/react", () => {
  const serwist = {
    addEventListener: (type: string, fn: () => void) =>
      h.listeners.set(type, fn),
    removeEventListener: (type: string) => h.listeners.delete(type),
    messageSkipWaiting: vi.fn(),
  };
  return { useSerwist: () => ({ serwist }) };
});

const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
      <SwUpdateNotifier />
    </NextIntlClientProvider>,
  );
const registration = (waiting: object | null) =>
  vi.stubGlobal(
    "navigator",
    Object.assign(Object.create(navigator), {
      serviceWorker: { getRegistration: async () => ({ waiting }) },
    }),
  );

beforeEach(() => {
  h.toast.mockClear();
  h.listeners.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the notice of a new version", () => {
  it("shows for a worker that was waiting before the page was ready", async () => {
    registration({});
    show();
    await waitFor(() => expect(h.toast).toHaveBeenCalledTimes(1));
    expect(h.toast).toHaveBeenCalledWith(
      en.pwa.updateAvailable,
      expect.objectContaining({ id: "sw-update" }),
    );
  });

  it("shows for one that comes later, and not without one", async () => {
    registration(null);
    show();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.toast).not.toHaveBeenCalled();
    act(() => h.listeners.get("waiting")?.());
    expect(h.toast).toHaveBeenCalledTimes(1);
  });
});
