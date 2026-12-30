import { describe, expect, it } from "vite-plus/test";

import { htmlIconHrefs, normalizeVendorWebsite } from "./vendor-logo.service";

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

describe("htmlIconHrefs", () => {
  it("reads exact link attributes and ranks Apple icon relations first", () => {
    const html = `
      <link data-rel="icon" href="/not-an-icon.png">
      <link rel="icon" data-href="/not-an-href.png">
      <link rel="site-icon" href="/not-a-relation.png">
      <link title="a > b" rel = "shortcut icon" href = "/icon.png?a=1&amp;b=2" sizes = 64x64>
      <link rel="apple-touch-icon-precomposed" href="/apple.png">
      <link rel=icon href=/small.png sizes=16x16>
    `;
    expect(htmlIconHrefs(html, "https://example.com/page")).toEqual([
      "https://example.com/apple.png",
      "https://example.com/icon.png?a=1&b=2",
      "https://example.com/small.png",
    ]);
  });
});
