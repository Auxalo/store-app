import { describe, expect, it } from "vitest";
import { bannerView } from "../catalog-ui";

/**
 * The POS banner before the catalog is on the phone: a spinner only while something is really on
 * its way; a state that will not move on by itself (no space, failed, removed) says so and offers
 * "Download now".
 */
describe("the catalog banner", () => {
  it("spins only while checking, downloading, swapping, or a run is about to start", () => {
    expect(bannerView("checking", false)).toBe("working");
    expect(bannerView("downloading", false)).toBe("working");
    expect(bannerView("swapping", false)).toBe("working");
    expect(bannerView("idle", true)).toBe("working");
  });

  it("says what stopped it otherwise", () => {
    expect(bannerView("noSpace", false)).toBe("noSpace");
    expect(bannerView("error", false)).toBe("error");
    expect(bannerView("paused", false)).toBe("paused");
    // Removed from this phone: nothing is running, nothing will start by itself.
    expect(bannerView("idle", false)).toBe("idle");
  });
});
