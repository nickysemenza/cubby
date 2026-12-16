import { describe, expect, it } from "vite-plus/test";

import { normalizeVendorWebsite } from "./vendor-logo.service";

describe("normalizeVendorWebsite", () => {
  it("normalizes scheme-less websites and ignores paths", () => {
    expect(normalizeVendorWebsite("www.Example.com/catalog?q=1")).toEqual({
      origin: "https://www.example.com",
      hostname: "example.com",
    });
  });

  it.each(["not-a-host", "http://localhost", "ftp://example.com"])(
    "rejects unsafe or unresolvable website %s",
    (website) => {
      expect(() => normalizeVendorWebsite(website)).toThrow(
        "Record a valid public vendor website",
      );
    },
  );
});
