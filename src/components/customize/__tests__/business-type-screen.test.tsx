// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en.json";
import { BusinessTypeScreen } from "../business-type-screen";

/**
 * Becoming a pharmacy: a general store's device does not have the pharmacy's screens, and the
 * counter needs them at once, so the shop changes only when they are saved.
 */

const h = vi.hoisted(() => ({
  saved: vi.fn(),
  set: vi.fn(async () => undefined),
  prepare: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  type: "retail",
}));
vi.mock("sonner", () => ({ toast: { error: h.error, success: h.success } }));
vi.mock("@/auth/pharmacy-files", () => ({ pharmacyFilesSaved: h.saved }));
vi.mock("@/auth/use-auth", () => ({
  useProfile: () => ({ role: "owner" }),
  preparePharmacy: h.prepare,
}));
vi.mock("@/hooks/use-business-type", () => ({ useBusinessType: () => h.type }));
vi.mock("@/hooks/use-setting", () => ({
  useSetting: () => ({ value: null, set: h.set }),
}));
vi.mock("@/hooks/use-shop-currency", () => ({ useSavedCurrency: () => "BDT" }));
vi.mock("@/hooks/use-tax", () => ({
  useTaxConfig: () => ({ inclusive: true }),
}));
vi.mock("@/lib/business-type", async (original) => ({
  ...(await original<typeof import("@/lib/business-type")>()),
  pharmacySwitchProblem: () => null,
}));
vi.mock("next/dynamic", () => ({ default: () => () => null }));

const choose = (type: string) => {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
      <BusinessTypeScreen />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId(`business-type-${type}`));
};

beforeEach(() => {
  vi.clearAllMocks();
  h.type = "retail";
});
afterEach(cleanup);

describe("changing the kind of shop", () => {
  it("to a pharmacy: first the screens, then the change", async () => {
    let done: (saved: boolean) => void = () => {};
    h.saved.mockReturnValue(
      new Promise<boolean>((resolve) => {
        done = resolve;
      }),
    );
    choose("pharmacy");
    await waitFor(() => expect(h.saved).toHaveBeenCalled());
    expect(h.set).not.toHaveBeenCalled();
    done(true);
    await waitFor(() => expect(h.set).toHaveBeenCalledWith("pharmacy"));
    await waitFor(() => expect(h.prepare).toHaveBeenCalledTimes(1));
  });

  it("refused, with the reason, when they cannot be saved (offline)", async () => {
    h.saved.mockResolvedValue(false);
    choose("pharmacy");
    await waitFor(() =>
      expect(h.error).toHaveBeenCalledWith(
        en.customize.businessType.needsInternet,
      ),
    );
    expect(h.set).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it("back to a general store needs nothing, and works offline", async () => {
    h.type = "pharmacy";
    choose("retail");
    await waitFor(() => expect(h.set).toHaveBeenCalledWith("retail"));
    expect(h.saved).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });
});
