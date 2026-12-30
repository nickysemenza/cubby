import imageVectors from "@cubby/schemas/golden-vectors/image-url.json";
import { IMAGE_WIDTHS } from "@cubby/schemas/values/client-constants";
import { describe, expect, it } from "vite-plus/test";

import { transformWidth, transformedImageUrl } from "./image-url";

const BUCKET_SRC = `${__R2_PUBLIC_URL__}/cubby/images/a.jpg`;

describe("transformWidth", () => {
  it.each([
    [256, 640],
    [800, 2048],
  ])("snaps interior %ipx rendered width to the %i rung", (rendered, rung) => {
    expect(transformWidth(rendered)).toBe(rung);
  });

  it("only ever produces a rung", () => {
    for (let width = 1; width <= 3000; width += 7) {
      expect(IMAGE_WIDTHS).toContain(transformWidth(width));
    }
  });
});

describe("transformedImageUrl", () => {
  it("leaves already-transformed URLs untouched", () => {
    const once = transformedImageUrl(BUCKET_SRC, 40);
    expect(transformedImageUrl(once, 800)).toBe(once);
  });

  it("passes through strings that are not URLs", () => {
    expect(transformedImageUrl("not a url", 40)).toBe("not a url");
  });
});

// Shared with apps/apple ImageTransformTests: the native app mints the same
// URLs so the edge cache is shared across clients, so the two must not drift.
describe("golden vectors", () => {
  const expand = (value: string) =>
    value.replaceAll("{bucket}", __R2_PUBLIC_URL__);

  it("shares the rung ladder", () => {
    expect([...IMAGE_WIDTHS]).toEqual(imageVectors.rungs);
  });

  it.each(imageVectors.widths)("snaps $rendered to $rung", (vector) => {
    expect(transformWidth(vector.rendered)).toBe(vector.rung);
  });

  it.each(imageVectors.rewrites)("rewrites $in", (vector) => {
    const input = expand(vector.in);
    expect(transformedImageUrl(input, vector.width)).toBe(
      vector.out === null ? input : expand(vector.out),
    );
  });
});
