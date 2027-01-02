import { describe, expect, it } from "vite-plus/test";

import { resolveTrackingLink } from "./tracking-link-resolver";

describe("resolveTrackingLink", () => {
  it("accepts tracking anchor text containing edit as a substring", async () => {
    const expedited = await resolveTrackingLink({
      href: "https://track.example.com/pkg/123",
      text: "Track expedited shipment",
    });
    expect(expedited.outcome).toBe("resolved");
    expect(expedited.finalUrl).toBe("https://track.example.com/pkg/123");

    const edition = await resolveTrackingLink({
      href: "https://track.example.com/pkg/456",
      text: "Track limited edition order",
    });
    expect(edition.outcome).toBe("resolved");
    expect(edition.finalUrl).toBe("https://track.example.com/pkg/456");
  });

  it("refuses anchor text with standalone edit action wording", async () => {
    const refused = await resolveTrackingLink({
      href: "https://track.example.com/pkg/789",
      text: "Edit delivery order",
    });
    expect(refused.outcome).toBe("refused");
    expect(refused.finalUrl).toBeNull();
  });
});
