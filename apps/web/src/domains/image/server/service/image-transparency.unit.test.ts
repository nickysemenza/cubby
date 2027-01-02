import { describe, expect, it } from "vite-plus/test";

import { buildPng } from "../png.fixtures";
import { hasMeaningfulPngTransparency } from "./image-transparency";

function rgbaPng(pixels: number[][]) {
  return buildPng(pixels.length, 1, 6, Uint8Array.from([0, ...pixels.flat()]), {
    zeroCrc: true,
  });
}

describe("transparent PNG validation", () => {
  it("rejects an opaque RGBA PNG", async () => {
    await expect(
      hasMeaningfulPngTransparency(rgbaPng([[10, 20, 30, 255]])),
    ).resolves.toBe(false);
  });
  it("accepts a PNG with visible and non-opaque pixels", async () => {
    await expect(
      hasMeaningfulPngTransparency(
        rgbaPng([
          [10, 20, 30, 128],
          [20, 30, 40, 255],
        ]),
      ),
    ).resolves.toBe(true);
  });
});
