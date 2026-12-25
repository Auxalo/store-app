// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useTranslations } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePreferences } from "@/stores/preferences";
import * as texts from "../messages";
import { loadMessages } from "../messages";
import bn from "../messages/bn.json";
import enPharmacy from "../messages/en.pharmacy.json";
import { needPharmacyTexts, usePharmacyTexts } from "../pharmacy-texts";
import { I18nProvider } from "../provider";

const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

function Screen({ expiry = false }: { expiry?: boolean }) {
  const t = useTranslations("common");
  // As the shared parts of the counter do: asked for in every shop, used only in a pharmacy.
  const ph = useTranslations("pharmacy");
  return (
    <p data-testid="text">
      {t("save")}|{expiry ? ph("noExpiry") : ""}
    </p>
  );
}
const app = (expiry: boolean) => (
  <I18nProvider>
    <Screen expiry={expiry} />
  </I18nProvider>
);
const text = () => screen.queryByTestId("text")?.textContent;

beforeEach(() => {
  errors.mockClear();
  usePreferences.getState().setLocale("bn");
  usePharmacyTexts.setState({ needed: false });
});
afterEach(cleanup);

describe("the app's texts", () => {
  it("a grocery's have none of the pharmacy's, and that is no error", async () => {
    render(app(false));
    await waitFor(() => expect(text()).toBe(`${bn.common.save}|`));
    expect(errors).not.toHaveBeenCalled();
    expect(usePharmacyTexts.getState().needed).toBe(false);
    const { messages } = await loadMessages("bn", false);
    expect("pharmacy" in messages).toBe(false);
  });

  it("a pharmacy text a screen wants to show loads them, in the language of the moment", async () => {
    render(app(true));
    await waitFor(() => expect(text()).toMatch(/\|\S/));
    expect(usePharmacyTexts.getState().needed).toBe(true);
    act(() => usePreferences.getState().setLocale("en"));
    await waitFor(() =>
      expect(text()).toBe(`Save|${enPharmacy.pharmacy.noExpiry}`),
    );
    expect(document.documentElement.lang).toBe("en");
    expect(errors).not.toHaveBeenCalled();
  });

  it("keeps what is on the screen until the new texts are there", async () => {
    render(app(false));
    await waitFor(() => expect(text()).toBe(`${bn.common.save}|`));
    act(() => needPharmacyTexts());
    expect(text()).toBe(`${bn.common.save}|`);
  });

  it("texts that did not load are asked for again, by itself and when the connection is back", async () => {
    const real = loadMessages;
    let fails = 0;
    const load = vi
      .spyOn(texts, "loadMessages")
      .mockImplementation((locale, pharmacy) =>
        pharmacy && fails-- > 0
          ? Promise.reject(new Error("no signal"))
          : real(locale, pharmacy),
      );
    try {
      fails = 1;
      render(app(true));
      await waitFor(() => expect(text()).toBe(`${bn.common.save}|`));
      await waitFor(() => expect(text()).toMatch(/\|\S/), { timeout: 3_000 });
      cleanup();

      usePharmacyTexts.setState({ needed: false });
      fails = 1;
      load.mockClear();
      render(app(true));
      await waitFor(() =>
        expect(load.mock.calls.filter(([, ph]) => ph)).toHaveLength(1),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => expect(text()).toMatch(/\|\S/), { timeout: 500 });
      // Once they are there, nothing more is asked for.
      load.mockClear();
      act(() => void window.dispatchEvent(new Event("online")));
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("a text missing for any other reason is still reported", async () => {
    const Broken = () => <>{useTranslations("common")("notThere" as never)}</>;
    render(
      <I18nProvider>
        <Broken />
      </I18nProvider>,
    );
    await waitFor(() => expect(errors).toHaveBeenCalled());
  });
});
