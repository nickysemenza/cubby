import {
  browserEvidenceDestination,
  browserEvidenceUrlMatches,
  expandTrackingUrlTemplate,
  parcelSourceDestination,
  trackingTemplateOrigin,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

describe("data-driven browser evidence URLs", () => {
  const templates = {
    parcel: "https://track.parcel.example/track?id={trackingNumber}",
    postal:
      "https://tools.postal.example/go/TrackConfirmAction?tLabels={trackingNumber}",
    express: "https://express.example/fedextrack/?trknbr={trackingNumber}",
  } as const;

  it("expands valid HTTPS tracking templates and rejects unsafe templates or tokens", () => {
    expect(
      expandTrackingUrlTemplate(templates.postal, "AA123456789CA")?.href,
    ).toBe(
      "https://tools.postal.example/go/TrackConfirmAction?tLabels=AA123456789CA",
    );
    expect(trackingTemplateOrigin(templates.postal)).toBe(
      "https://tools.postal.example",
    );
    for (const badTemplate of [
      "http://tools.postal.example/track?id={trackingNumber}",
      "https://user@tools.postal.example/track?id={trackingNumber}",
      "https://tools.postal.example/track",
      "https://tools.postal.example/track?a={trackingNumber}&b={trackingNumber}",
      "https://tools.postal.example/track?id={trackingNumber}#frag",
      "https://tools.postal.example/cancel/{trackingNumber}",
      "https://tools.postal.example/%63ancel?id={trackingNumber}",
      "https://tools.postal.example/track?action=cancel&id={trackingNumber}",
      "https://tools.postal.example/track?next=https://other.example/&id={trackingNumber}",
      "https://tools.postal.example/track?email=a@b.example&id={trackingNumber}",
      "https://{trackingNumber}.postal.example/track",
    ])
      expect(
        expandTrackingUrlTemplate(badTemplate, "AA123456789CA"),
      ).toBeNull();

    for (const badNumber of [
      "short",
      "not-a-number",
      "AA123456789CA#",
      "123456789012/cancel",
    ])
      expect(expandTrackingUrlTemplate(templates.postal, badNumber)).toBeNull();
  });

  it("accepts a single literal tracking path or query within the template origin", () => {
    const trackingNumber = "AB123456789CA";
    const destinationUrl = expandTrackingUrlTemplate(
      templates.postal,
      trackingNumber,
    )!.href;
    const target = {
      kind: "carrier_tracking",
      destinationUrl,
      trackingNumber,
    } as const;
    const url = "https://tools.postal.example/tracking/" + trackingNumber;
    const read = (sourceUrl: string) =>
      browserEvidenceDestination({ ...target, sourceUrl })?.href;
    expect(read(url)).toBe(url);
    expect(
      parcelSourceDestination(
        destinationUrl,
        trackingNumber,
        "https://tools.postal.example/track?tracking_number=" + trackingNumber,
      )?.href,
    ).toBe(
      "https://tools.postal.example/track?tracking_number=" + trackingNumber,
    );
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
      templates.parcel,
      "1Z0000000000000000",
      "https://track.parcel.example/track?id=1Z0000000000000000",
    ],
    [
      templates.postal,
      "9400000000000000000000",
      "https://tools.postal.example/go/TrackConfirmAction?tLabels=9400000000000000000000",
    ],
    [
      templates.express,
      "999000000001",
      "https://express.example/fedextrack/?trknbr=999000000001",
    ],
  ] as const)(
    "starts from the configured template URL and restricts reads to its HTTPS origin",
    (template, trackingNumber, url) => {
      const destinationUrl = expandTrackingUrlTemplate(
        template,
        trackingNumber,
      )!.href;
      expect(destinationUrl).toBe(url);
      const target: BrowserEvidenceTarget = {
        kind: "carrier_tracking",
        destinationUrl,
        trackingNumber,
      };
      expect(browserEvidenceDestination(target)?.href).toBe(url);
      expect(browserEvidenceUrlMatches(target, url)).toBe(true);
      expect(
        browserEvidenceUrlMatches(
          target,
          new URL("/new-route?opaque=1#status", url).href,
        ),
      ).toBe(true);
      for (const changed of [
        url.replace("https:", "http:"),
        url.replace("https://", "https://user@"),
        url.replace(/\.example/u, ".example.invalid"),
        url.replace(".example/", ".example:8443/"),
        "blob:" + url,
      ]) {
        expect(browserEvidenceUrlMatches(target, changed)).toBe(false);
      }
    },
  );

  it("binds order history destinations strictly to the enrolled HTTPS origin", () => {
    const target: BrowserEvidenceTarget = {
      kind: "missing_order",
      vendorAccount: parseShortcodeFor("vendorAccount", "VACCT-SHP22"),
      history: { origin: "https://shop.example", key: "b".repeat(64) },
      accountIdentityDigest: "a".repeat(64),
      orderNumber: "ORD-9001",
      page: 2,
    };
    const url = browserEvidenceDestination(target)!;
    expect(url.href).toBe("https://shop.example/");
    expect(browserEvidenceUrlMatches(target, "https://shop.example/")).toBe(
      true,
    );
    expect(browserEvidenceUrlMatches(target, "https://other.example/")).toBe(
      false,
    );
    expect(
      browserEvidenceUrlMatches(target, "https://shop.example/#hash"),
    ).toBe(false);
  });
});
