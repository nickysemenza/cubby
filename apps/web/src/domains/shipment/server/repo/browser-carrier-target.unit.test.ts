import {
  browserEvidenceDestination,
  browserEvidenceUrlMatches,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

describe("fixed browser evidence URLs", () => {
  it("accepts an inbound postal ID only on the selected carrier", () => {
    const target = {
      kind: "carrier_tracking",
      carrier: "usps",
      trackingNumber: "AA123456789CA",
    } as const;
    expect(browserEvidenceDestination(target)?.origin).toBe(
      "https://tools.usps.com",
    );
    for (const carrier of ["ups", "fedex"] as const)
      expect(browserEvidenceDestination({ ...target, carrier })).toBeNull();
    for (const trackingNumber of [
      "AA12345678CA",
      "AA1234567891A",
      "AA123456789CA#",
    ])
      expect(
        browserEvidenceDestination({ ...target, trackingNumber }),
      ).toBeNull();
  });

  it("accepts a single literal tracking path within the selected origin", () => {
    const trackingNumber = "AB123456789CA";
    const target = {
      kind: "carrier_tracking",
      carrier: "usps",
      trackingNumber,
    } as const;
    const url = "https://tools.usps.com/tracking/" + trackingNumber;
    const read = (sourceUrl: string) =>
      browserEvidenceDestination({ ...target, sourceUrl })?.href;
    expect(read(url)).toBe(url);
    for (const bad of [
      url + "#",
      url + "?",
      url + "?id=" + trackingNumber,
      url + "/cancel",
      url + "A",
      url.replace("tracking/", "cancel/"),
      url.replace("tracking/", "other/../tracking/"),
      url.replace("tracking/", "tracking/%2F"),
      url.replace("tools.", "other."),
      url.replace("https:", "http:"),
      url.replace("tools.", "user@tools."),
    ])
      expect(read(bad)).toBeUndefined();
  });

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
    "starts %s at the official URL and restricts reads to its HTTPS origin",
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
        url.replace(".com/", ".com:8443/"),
        "blob:" + url,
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
      "usps",
      "9400000000000000000000",
      "https://tools.usps.com/tracking/?tLabels=9400000000000000000000",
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
    "allows %s to change its route without using the URL as parcel proof",
    (carrier, trackingNumber, url) => {
      const target = {
        kind: "carrier_tracking",
        carrier,
        trackingNumber,
      } as const;
      expect(browserEvidenceUrlMatches(target, url)).toBe(true);
      expect(
        browserEvidenceUrlMatches(
          target,
          new URL("/new-route?opaque=1#status", url).href,
        ),
      ).toBe(true);
      expect(
        browserEvidenceUrlMatches(
          target,
          url.replace(".com/", ".com.example.test/"),
        ),
      ).toBe(false);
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
