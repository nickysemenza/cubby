import {
  browserEvidenceDestination,
  browserEvidenceUrlMatches,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

describe("fixed browser evidence URLs", () => {
  it.each([
    [
      "ups",
      "1Z0000000000000000",
      "https://www.ups.com/track?tracknum=1Z0000000000000000",
    ],
    [
      "usps",
      "9400000000000000000000",
      "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400000000000000000000",
    ],
    [
      "fedex",
      "999000000001",
      "https://www.fedex.com/fedextrack/?trknbr=999000000001",
    ],
  ] as const)(
    "binds %s to one official URL and exact number",
    (carrier, trackingNumber, url) => {
      const target = {
        kind: "carrier_tracking",
        carrier,
        trackingNumber,
      } as const;
      expect(browserEvidenceDestination(target)?.href).toBe(url);
      expect(browserEvidenceUrlMatches(target, url)).toBe(true);
      for (const changed of [
        url.replace("https:", "http:"),
        url.replace("https://", "https://user@"),
        url.replace(/\.com/u, ".com.example.test"),
        url.replace(trackingNumber, trackingNumber.slice(1)),
        url + "&other=123",
        url + "&" + new URL(url).search.slice(1),
        url + "#status",
      ]) {
        expect(browserEvidenceUrlMatches(target, changed)).toBe(false);
      }
      expect(
        browserEvidenceDestination({
          ...target,
          trackingNumber: "not-a-number",
        }),
      ).toBeNull();
    },
  );

  it.each([
    [
      "ups",
      "1Z0000000000000000",
      "https://www.ups.com/track?loc=en_US&tracknum=1Z0000000000000000&requester=ST/",
    ],
    [
      "usps",
      "9400000000000000000000",
      "https://tools.usps.com/tracking/9400000000000000000000",
    ],
    [
      "fedex",
      "999000000001",
      "https://www.fedex.com/wtrk/track/?trknbr=999000000001",
    ],
    [
      "fedex",
      "999000000001",
      "https://www.fedex.com/fedextrack/?trknbr=999000000001&trkqual=1234567890~999000000001~FX",
    ],
  ] as const)(
    "verifies the entire %s redirect",
    (carrier, trackingNumber, url) => {
      const target = {
        kind: "carrier_tracking",
        carrier,
        trackingNumber,
      } as const;
      expect(browserEvidenceUrlMatches(target, url)).toBe(true);
      for (const changed of [
        url.replace(trackingNumber, trackingNumber.slice(1)),
        url.replace(".com/", ".com.example.test/"),
        url + "#other",
        url + (url.includes("?") ? "&" : "?") + "extra=1",
        ...(url.includes("trkqual=")
          ? [
              url.replace("~999000000001", "~999000000002"),
              url.replace("/fedextrack/", "/wtrk/track/"),
              url + "&trkqual=1234567890~999000000001~FX",
            ]
          : []),
      ])
        expect(browserEvidenceUrlMatches(target, changed)).toBe(false);
    },
  );

  it("requires the verified history page cursor and its unchanged filters", () => {
    const target: BrowserEvidenceTarget = {
      kind: "missing_order",
      accountIdentityDigest: "a".repeat(64),
      orderNumber: "12-34567-89012",
      page: 9,
    };
    const url = browserEvidenceDestination(target)!;
    expect(browserEvidenceUrlMatches(target, url.href)).toBe(true);
    expect(browserEvidenceUrlMatches({ ...target, page: 10 }, url.href)).toBe(
      false,
    );
    url.searchParams.set("filter", "unexpected");
    expect(browserEvidenceUrlMatches(target, url.href)).toBe(false);
  });
});
