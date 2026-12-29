import type { TrackingPageExtraction } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it, vi } from "vite-plus/test";

import { readTrackingPage } from "./tracking-page-scraper";

const first = "1Z0000000000000101";
const second = "1Z0000000000000102";
const url = "https://tracking.example.test/shipments";

const modelParcel = {
  trackingNumber: first,
  carrierName: null,
  status: "delivered",
  statusText: "Delivered on December 8, 2026",
  eventDate: "2026-12-08",
  expectedFrom: null,
  expectedUntil: null,
} satisfies TrackingPageExtraction["parcels"][number];

const read = (
  body: string,
  parcel: TrackingPageExtraction["parcels"][number] = modelParcel,
) => {
  const extract = vi.fn(async () => ({ parcels: [parcel] }));
  return {
    extract,
    reading: readTrackingPage(
      {
        url,
        expectedNumbers: [first, second],
        trackingless: false,
        today: "2026-12-12",
      },
      {
        browser: null,
        egress: null,
        fetcher: async () =>
          new Response(
            `<!doctype html><html><body><main>${body}</main></body></html>`,
            {
              headers: { "Content-Type": "text/html" },
            },
          ),
        usage: { operation: "synthetic tracking page" },
        extract,
      },
    ),
  };
};

const shipmentSections = `
  <p>Tracking number: ${first}</p>
  <p>Carrier: UPS</p>
  <p>Delivered on December 8, 2026</p>
  <p>Tracking number: ${second}</p>
  <p>In transit</p>
  <p>Estimated delivery: December 11, 2026</p>
`;

describe("tracking page model evidence", () => {
  it("retains only dates printed in the selected parcel's section", async () => {
    const valid = read(shipmentSections);
    await expect(valid.reading).resolves.toMatchObject({
      outcome: "read",
      via: "model",
      parcels: [{ status: "delivered", eventDay: "2026-12-08" }],
    });
    expect(valid.extract).toHaveBeenCalledOnce();

    const invented = read(shipmentSections, {
      ...modelParcel,
      eventDate: "2026-12-09",
      expectedFrom: "2026-12-11",
      expectedUntil: "2026-12-11",
    });
    await expect(invented.reading).resolves.toMatchObject({
      outcome: "read",
      via: "model",
      parcels: [{ eventDay: null, expectedFrom: null, expectedUntil: null }],
    });
  });

  it("rejects a copied quote from a sibling or a conflicting classification", async () => {
    for (const parcel of [
      { ...modelParcel, trackingNumber: second },
      { ...modelParcel, status: "in_transit" as const },
    ]) {
      await expect(
        read(shipmentSections, parcel).reading,
      ).resolves.toMatchObject({
        outcome: "no_match",
      });
    }
  });
});

it("does not turn a backwards explicit range into a point forecast", async () => {
  const result = await readTrackingPage(
    { url, expectedNumbers: [first], trackingless: false, today: "2026-12-12" },
    {
      browser: null,
      egress: null,
      usage: null,
      fetcher: async () =>
        new Response(
          `<main><p>Tracking number: ${first}</p><p>Expected delivery between 2026-12-16 and 2026-12-14</p></main>`,
          { headers: { "Content-Type": "text/html" } },
        ),
    },
  );
  expect(result.outcome).toBe("no_match");
});
