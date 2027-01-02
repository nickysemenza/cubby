import { describe, expect, it } from "vite-plus/test";

import {
  extractUrlAsin,
  knownIndexHash,
  normalizeBrowserDomain,
  normalizeKnownUrl,
} from "./browser-domains";

describe("normalizeKnownUrl", () => {
  it("sorts query keys and duplicate values by UTF-16 code units regardless of locale", () => {
    // In en-US `localeCompare`, "ä" sorts before "z"; in sv-SE, "ä" sorts after "z".
    // UTF-16 code-unit order always puts "Z" (90) < "a" (97) < "z" (122) < "ä" (228).
    const first = normalizeKnownUrl(
      "https://www.shop.example/items/42/?%C3%A4=1&z=2&Z=3&a=4&utm_source=mail#top",
    );
    const second = normalizeKnownUrl(
      "https://shop.example/items/42?a=4&Z=3&z=2&%C3%A4=1&fbclid=abc",
    );

    expect(first).toBe("shop.example/items/42?Z=3&a=4&z=2&%C3%A4=1");
    expect(second).toBe(first);

    // Duplicate keys sort their values by code units too ("Z" < "z" < "ä").
    expect(
      normalizeKnownUrl(
        "https://shop.example/items?color=%C3%A4&color=z&color=Z",
      ),
    ).toBe("shop.example/items?color=Z&color=z&color=%C3%A4");
  });

  it("produces identical hashes regardless of input query parameter order", async () => {
    const a = normalizeKnownUrl("https://shop.example/p?%C3%A4=1&z=2");
    const b = normalizeKnownUrl("https://shop.example/p?z=2&%C3%A4=1");
    expect(a).toBe("shop.example/p?z=2&%C3%A4=1");
    expect(b).toBe(a);
    expect(await knownIndexHash(`url:${a}`)).toBe(
      await knownIndexHash(`url:${b}`),
    );
  });

  it("rejects non-http(s) URLs and extracts Amazon ASINs only on Amazon domains", () => {
    expect(normalizeKnownUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowserDomain("https://www.Shop.Example/path")).toBe(
      "shop.example",
    );
    expect(extractUrlAsin("https://www.amazon.com/dp/B0SYNMUG01")).toBe(
      "B0SYNMUG01",
    );
    expect(extractUrlAsin("https://shop.example/dp/B0SYNMUG01")).toBeNull();
    expect(extractUrlAsin("https://www.amazon.com./dp/B0SYNMUG01")).toBe(
      "B0SYNMUG01",
    );
  });
});
