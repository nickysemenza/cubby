import { describe, expect, it } from "vite-plus/test";

import { deriveMealPhotoHome } from "./photo-shelf-context";

describe("saved meal photo home", () => {
  it("finds one cluster across longitude wrapping and uses the coordinate median", () => {
    expect(
      deriveMealPhotoHome([
        { lat: 40, lng: 179.9998 },
        { lat: 40, lng: 179.9999 },
        { lat: 40, lng: 180 },
        { lat: 40, lng: -179.9999 },
        { lat: 40, lng: -179.9998 },
        { lat: 41, lng: 12 },
      ]),
    ).toEqual({ lat: 40, lng: -180, radiusMeters: 150 });
  });

  it("withholds home when evidence is sparse or equally concentrated elsewhere", () => {
    const a = { lat: 40, lng: 30 };
    const b = { lat: 42, lng: 30 };
    expect(deriveMealPhotoHome([a, a, a, a])).toBeNull();
    expect(deriveMealPhotoHome([a, a, a, a, a, b, b, b, b, b])).toBeNull();
  });
});
