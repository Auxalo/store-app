// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en.json";
import { PartyPicker } from "../party-picker";

const run = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({})));
vi.mock("@/data/hooks", () => ({
  useCommand: () => run,
  useList: () => ({ items: [], status: "ready" }),
}));
// The dialog, as the part of it that matters here: a portal out of the page's own tree.
vi.mock("@/components/shared/responsive-dialog", () => ({
  ResponsiveDialog: ({ children }: { children: React.ReactNode }) =>
    createPortal(children, document.body),
}));

afterEach(() => run.mockClear());

describe("adding a supplier from inside another form", () => {
  it("saves the supplier only, not the form around the picker (portals bubble)", async () => {
    const outer = vi.fn((e: React.FormEvent) => e.preventDefault());
    const picked = vi.fn();
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
        <form onSubmit={outer}>
          <PartyPicker
            kind="supplier"
            open
            onOpenChange={() => undefined}
            selectedId="old"
            onSelect={picked}
            noneLabel="None"
          />
        </form>
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByText(en.suppliers.add));
    fireEvent.change(screen.getByLabelText(en.suppliers.name), {
      target: { value: "Square rep" },
    });
    await act(async () => {
      fireEvent.click(screen.getByText(en.common.save));
    });
    expect(run.mock.calls.map((c) => c[0])).toEqual(["supplier.create"]);
    expect(picked).toHaveBeenCalledWith(expect.any(String), "Square rep");
    expect(outer).not.toHaveBeenCalled();
  });
});
