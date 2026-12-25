// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShopBillingPanel } from "../shop-billing-panel";

/** The operator's billing form: the shop is read again after a save, while the next field is typed. */

const sent = vi.hoisted(() => [] as unknown[]);
vi.mock("../admin-api", () => ({
  reasonOf: () => "failed",
  adminFetch: async (_path: string, init?: { body?: unknown }) => {
    if (init?.body) sent.push(init.body);
    return { ok: !!init?.body, status: 200, data: {} };
  },
}));
vi.mock("../payments-panel", () => ({ PaymentsPanel: () => null }));

type Billing = ComponentProps<typeof ShopBillingPanel>["billing"];
const saved: Billing = {
  mode: "paid",
  state: "trial",
  planId: "m1",
  planName: "1 month",
  price: 50_000,
  customPrice: false,
  months: 1,
  paidOnce: false,
  paidUntil: "2027-01-24T17:59:59.999Z",
  lockAt: "2027-01-27T17:59:59.999Z",
  graceDays: null,
  provisionalUntil: null,
  daysLeft: 30,
};

let reload: (billing: Billing) => void;
function Shop() {
  const [billing, setBilling] = useState(saved);
  reload = setBilling;
  return (
    <ShopBillingPanel
      storeId="s1"
      billing={billing}
      onChange={async () => {}}
    />
  );
}

const field = (id: string) => screen.getByTestId(id) as HTMLInputElement;

beforeEach(() => {
  sent.length = 0;
  render(<Shop />);
});
afterEach(cleanup);

it("a reload after saving the plan keeps the end date typed meanwhile, and that date is sent", async () => {
  fireEvent.change(field("admin-grace"), { target: { value: "0" } });
  fireEvent.click(screen.getByTestId("admin-save-plan"));
  await screen.findByText("Plan saved.");
  fireEvent.change(field("admin-until"), { target: { value: "2026-12-24" } });
  act(() => reload({ ...saved, graceDays: 0 }));

  expect(field("admin-grace").value).toBe("0");
  expect(field("admin-until").value).toBe("2026-12-24");
  fireEvent.click(screen.getByTestId("admin-set-until"));
  await screen.findByText("End date set.");
  expect(sent.at(-1)).toEqual({ paidUntil: "2026-12-24" });
});

it("a field shows its new value when that is what changed", async () => {
  act(() => reload({ ...saved, paidUntil: "2027-02-24T17:59:59.999Z" }));
  expect(field("admin-until").value).toBe("2027-02-24");
});
