import { describe, expect, it } from "vitest";
import { ownerCreateSchema, ownerSignupSchema } from "../auth";
import { pharmacyChangesSchema, pharmacyFieldsSchema } from "../medicine";

const owner = {
  storeName: "City Pharmacy",
  ownerName: "Rahim",
  username: "rahim",
  password: "secret-pass",
  email: "rahim@example.com",
};

describe("sign-up", () => {
  it("takes the kind of shop, and works without it", () => {
    expect(
      ownerSignupSchema.parse({ ...owner, businessType: "pharmacy" })
        .businessType,
    ).toBe("pharmacy");
    expect(ownerSignupSchema.parse(owner).businessType).toBeUndefined();
    expect(
      ownerSignupSchema.safeParse({ ...owner, businessType: "bakery" }).success,
    ).toBe(false);
    expect(ownerCreateSchema.parse(owner)).not.toHaveProperty("businessType");
  });
});

describe("a checked custom medicine", () => {
  it("customOk is an edit of its own and never set by default", () => {
    expect(pharmacyChangesSchema.parse({ customOk: true })).toEqual({
      customOk: true,
    });
    expect(pharmacyFieldsSchema.parse({})).not.toHaveProperty("customOk");
  });
});
