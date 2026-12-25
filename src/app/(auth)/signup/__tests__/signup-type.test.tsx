// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://pharmacy.localhost/signup" }
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en.json";
import SignupPage from "../page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/config/signup", () => ({ SIGNUP_OPEN: true }));
vi.mock("@/auth/client", () => ({
  authClient: { signIn: { username: async () => ({ error: null }) } },
}));
vi.mock("@/components/shared/responsive-dialog", () => ({
  ResponsiveDialog: () => null,
}));

afterEach(() => vi.unstubAllGlobals());

it("the address preselects the kind of shop, and the one chosen is what is sent", async () => {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 500 });
    }),
  );
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
      <SignupPage />
    </NextIntlClientProvider>,
  );
  const card = (id: string) =>
    screen.getByTestId(`signup-type-${id}`) as HTMLInputElement;
  expect(card("pharmacy").checked).toBe(true);
  expect(card("retail").checked).toBe(false);

  for (const [label, value] of [
    [en.auth.storeName, "Lazz"],
    [en.auth.ownerName, "Rahim"],
    [en.auth.username, "rahim01"],
    [en.auth.email, "rahim@example.test"],
    [en.auth.password, "password123"],
  ])
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const submit = () =>
    act(async () => {
      fireEvent.submit(
        screen.getByRole("button", { name: en.auth.createAccount }),
      );
    });
  await submit();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    storeName: "Lazz",
    businessType: "pharmacy",
  });

  fireEvent.click(card("retail"));
  await submit();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1].businessType).toBe("retail");
});
