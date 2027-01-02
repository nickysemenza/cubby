import { describe, expect, it } from "vite-plus/test";

import {
  distinctSenderDomain,
  distinctWebsiteDomain,
  isSharedDeliveryOrRelaySender,
  senderHost,
  SHARED_PLATFORM_DOMAINS,
} from "./domains";

describe("vendor sender domain classification", () => {
  it("flags generic package-tracking, shipping-label, and delivery services as shared delivery senders without demoting SHARED_PLATFORM_DOMAINS", () => {
    for (const sender of [
      "track@packagetrackr.com",
      "team@packagetrackr.com",
      "no-reply@endicia.com",
      "tracking@aftership.com",
      "updates@route.com",
      "updates@routeapp.io",
      "notify@17track.net",
      "alerts@parcelsapp.com",
      "shipping@shipstation.com",
      "labels@goshippo.com",
      "labels@shippo.com",
      "noreply@stamps.com",
      "notify@pirateship.com",
      "dispatch-100001@synth-carrier.grasshopperlabs.co",
    ]) {
      expect(isSharedDeliveryOrRelaySender(sender)).toBe(true);
    }
    expect(SHARED_PLATFORM_DOMAINS.has("packagetrackr.com")).toBe(false);
    expect(SHARED_PLATFORM_DOMAINS.has("stamps.com")).toBe(false);
    // First-party postage Vendors keep distinct website/sender domains for own-site proof.
    expect(distinctWebsiteDomain("https://www.stamps.com/")).toBe("stamps.com");
    expect(distinctSenderDomain("receipts@stamps.com")).toBe("stamps.com");
    expect(distinctWebsiteDomain("https://www.pirateship.com/")).toBe(
      "pirateship.com",
    );
  });

  it("flags multi-party relay subdomains while keeping their parent domain eligible", () => {
    expect(isSharedDeliveryOrRelaySender("member_synth@members.ebay.com")).toBe(
      true,
    );
    expect(isSharedDeliveryOrRelaySender("ebay@ebay.com")).toBe(false);
    expect(distinctSenderDomain("ebay@ebay.com")).toBe("ebay.com");

    expect(
      isSharedDeliveryOrRelaySender(
        "10000000001.10000000002.abc@txt.voice.google.com",
      ),
    ).toBe(true);
    expect(isSharedDeliveryOrRelaySender("payments-noreply@google.com")).toBe(
      false,
    );
  });

  it("keeps merchant-specific tracking subdomains and merchant mail hosts eligible", () => {
    expect(
      isSharedDeliveryOrRelaySender("no-reply@synth-brand.narvar.com"),
    ).toBe(false);
    expect(distinctSenderDomain("no-reply@synth-brand.narvar.com")).toBe(
      "narvar.com",
    );
    expect(
      isSharedDeliveryOrRelaySender("notifications@synth-store.glympse.com"),
    ).toBe(false);
    expect(
      distinctSenderDomain("deliverystatus@logistics.synth-club.example"),
    ).toBe("synth-club.example");
    expect(senderHost("deliverystatus@logistics.synth-club.example")).toBe(
      "logistics.synth-club.example",
    );
  });
});
