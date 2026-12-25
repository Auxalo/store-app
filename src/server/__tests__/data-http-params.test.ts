import { describe, expect, it, vi } from "vitest";
import type * as z from "zod";
import { listParamsSchemas, RESOURCES } from "@/data/spec";
import { paramsFromSearch } from "@/server/data/http";

vi.mock("server-only", () => ({}));

/** The yes/no filters of a list (z.boolean(), with or without a default). */
function booleanKeys(schema: z.ZodType): string[] {
  const shape = (schema as unknown as { shape?: Record<string, z.ZodType> })
    .shape;
  if (!shape) return [];
  return Object.entries(shape)
    .filter(([, field]) => {
      let def = (field as unknown as { _zod: { def: Record<string, unknown> } })
        ._zod.def;
      while (def.type === "default" || def.type === "optional")
        def = (def.innerType as { _zod: { def: Record<string, unknown> } })._zod
          .def;
      return def.type === "boolean";
    })
    .map(([key]) => key);
}

describe("list params from the address (online lists)", () => {
  it("reads every yes/no filter of every list (a missing one answered 400)", () => {
    let seen = 0;
    for (const resource of RESOURCES) {
      for (const key of booleanKeys(listParamsSchemas[resource])) {
        seen++;
        const on = paramsFromSearch(
          resource,
          new URLSearchParams({ [key]: "true" }),
        ) as Record<string, unknown>;
        expect(on[key], `${resource}.${key}`).toBe(true);
        const off = paramsFromSearch(
          resource,
          new URLSearchParams({ [key]: "false" }),
        ) as Record<string, unknown>;
        expect(off[key], `${resource}.${key}`).toBe(false);
      }
    }
    // dueOnly (2 lists), creditOnly, the pharmacy's "to review".
    expect(seen).toBeGreaterThanOrEqual(4);
  });

  it("the medicines list's 'to review' filter", () => {
    expect(
      paramsFromSearch(
        "pharmacyProducts",
        new URLSearchParams({ review: "true" }),
      ),
    ).toMatchObject({ review: true });
  });
});
