// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { lazy, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en.json";
import { lazyPart } from "../lazy-part";

const h = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: { warning: h.warning } }));
vi.spyOn(console, "warn").mockImplementation(() => undefined);
afterEach(cleanup);

describe("a pharmacy part of a screen every shop has", () => {
  it("whose script cannot be loaded leaves the rest of the screen working, and says so", async () => {
    const Missing = lazy(async () => ({
      default: await lazyPart<{ id: string }>(
        Promise.reject(new Error("ChunkLoadError")),
      ),
    }));
    const There = lazy(async () => ({
      default: await lazyPart(
        Promise.resolve(({ id }: { id: string }) => <i>{id}</i>),
      ),
    }));
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
        <p>the counter</p>
        <Suspense>
          <Missing id="a" />
          <There id="there" />
        </Suspense>
      </NextIntlClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("there")).toBeTruthy());
    expect(screen.getByText("the counter")).toBeTruthy();
    expect(h.warning).toHaveBeenCalledWith(
      en.common.partMissing,
      expect.objectContaining({ id: "part-missing" }),
    );
  });
});
