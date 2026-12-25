import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreDB } from "@/db/local/db";
import { newId } from "@/lib/ids";
import { localProductsOfCatalog, onlineProductsOfCatalog } from "../pharmacy";

/** The shop's products of a few catalog medicines ("did you mean"), in either mode. */

const products = [
  { id: "p-napa", name: "Napa", isActive: true },
  { id: "p-seclo", name: "Seclo 20", isActive: true },
  { id: "p-hidden", name: "Seclo old", isActive: false },
  { id: "p-replaced", name: "Seclo strip", isActive: true, replacedBy: "x" },
];
const records = [
  { id: "p-napa:ph", productId: "p-napa", catalogId: "i-napa" },
  { id: "p-seclo:ph", productId: "p-seclo", catalogId: "i-seclo" },
  { id: "p-hidden:ph", productId: "p-hidden", catalogId: "i-seclo" },
  { id: "p-replaced:ph", productId: "p-replaced", catalogId: "i-seclo" },
  { id: "p-gone:ph", productId: "p-gone", catalogId: "i-seclo" },
];
const names = (list: Array<{ name: string }>) => list.map((p) => p.name);

afterEach(() => vi.unstubAllGlobals());

describe("the shop's products of catalog medicines", () => {
  it("offline: in the order asked for, without hidden, replaced or deleted ones", async () => {
    const db = new StoreDB(`shop-${newId()}`);
    await db.products.bulkPut(products as never);
    await db.pharmacyProducts.bulkPut(records as never);
    expect(
      names(await localProductsOfCatalog(["i-seclo", "i-none", "i-napa"], db)),
    ).toEqual(["Seclo 20", "Napa"]);
    expect(await localProductsOfCatalog([], db)).toEqual([]);
  });

  it("online: the same from the server", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      const catalogId = url.searchParams.get("catalogId");
      if (url.pathname === "/api/data/pharmacyProducts")
        return Response.json({
          items: records.filter((r) => r.catalogId === catalogId),
          nextCursor: null,
        });
      const record = products.find((p) => url.pathname.endsWith(`/${p.id}`));
      return record
        ? Response.json({ record, extra: {} })
        : Response.json({ code: "NOT_FOUND" }, { status: 404 });
    });
    expect(
      names(await onlineProductsOfCatalog(["i-seclo", "i-none", "i-napa"])),
    ).toEqual(["Seclo 20", "Napa"]);
  });
});
