import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  EMPTY_TOKEN_TWEAKS,
  loadStoredTokenTweaks,
  TWEAKABLE_RADII,
} from "./token-tweaker-state";

const STORAGE_KEY = "cubby:ui-catalog:token-tweaks:v1";

describe("loadStoredTokenTweaks", () => {
  afterEach(() => {
    window.sessionStorage.removeItem(STORAGE_KEY);
  });

  it("ignores malformed metric values instead of coercing them to 0px or partial integers", () => {
    const radiusToken = TWEAKABLE_RADII[0]!.token;
    const validToken = TWEAKABLE_RADII[1]!.token;
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        colors: {},
        values: {
          [radiusToken]: "abcpx",
          [validToken]: "12xyzpx",
        },
      }),
    );

    expect(loadStoredTokenTweaks()).toEqual(EMPTY_TOKEN_TWEAKS);
  });

  it("loads strictly formatted unit values", () => {
    const radiusToken = TWEAKABLE_RADII[0]!.token;
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        colors: {},
        values: {
          [radiusToken]: "10px",
        },
      }),
    );

    expect(loadStoredTokenTweaks().values[radiusToken]).toBe("10px");
  });
});
