import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { shortcode } from "@cubby/schemas/identifiers";
import { render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { Unfolded } from "~/ui/surfaces/disclosure";

import { ShipmentTrackingSlot } from "./shipment-tracking-slot";

installFeatures();

const SHIPMENT_ID = shortcode("SHIP-4K7M");
const SHOP_ORDER_ID = shortcode("SHO-4K7M");
const EMAIL_ID = shortcode("EML-4K7M");

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
let reportPayload: EntityReportOut;

const liveEnvelope = <T,>(value: T) => ({
  current: {
    assignment: null,
    controls: { kind: "readonly" as const, reason: "computed" as const },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "value" as const, value },
      provenance: { kind: "computed" as const },
    },
  },
});

function makeRecord(): DetailRecordOf<"shipment"> {
  return {
    id: SHIPMENT_ID,
    displayName: "Synthetic Parcel",
    name: "Synthetic Parcel",
    purchaseId: null,
    products: [],
    emails: [],
    orderId: null,
    vendorName: null,
    carrierId: null,
    trackingNumber: "EX849201442AU",
    extraTrackingNumbers: [],
    purpose: "incoming",
    notes: null,
    createdAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    fields: {
      carrierName: liveEnvelope("Synthetic Carrier"),
      deliveryStatus: liveEnvelope("in_transit"),
      expectedDeliveryDate: liveEnvelope("2026-12-24"),
      expectedDeliveryWindow: liveEnvelope("Dec 24"),
      firstEventDate: liveEnvelope("2026-12-13"),
      lastEventDate: liveEnvelope("2026-12-20"),
      shipmentStatus: liveEnvelope("in_transit"),
      activityDate: liveEnvelope("2026-12-20"),
    },
  } as unknown as DetailRecordOf<"shipment">;
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-12-20T19:36:00-08:00"),
  });
  harness = createBrowserTestHarness();
  reportPayload = {
    blocks: [
      {
        kind: "records",
        title: "Delivery estimates",
        empty: "No current delivery estimates.",
        rows: [
          {
            entity: null,
            id: null,
            key: "est-carrier",
            title: "Dec 24",
            trailing: null,
            badges: [{ label: "Latest carrier estimate", tone: "muted" }],
            sources: [{ icon: "shipment", label: "Parcel" }],
            lines: [
              {
                text: "Last seen Dec 20, 2026, 7:00 PM · 36 minutes ago",
                tone: "muted",
              },
            ],
          },
          {
            entity: null,
            id: null,
            key: "est-shop",
            title: "Dec 23",
            trailing: null,
            badges: [{ label: "Conflicting estimate", tone: "warning" }],
            sources: [
              {
                icon: "shopOrder",
                label: "Shop",
                ref: { entity: "shopOrder", id: SHOP_ORDER_ID },
              },
            ],
            lines: [
              {
                text: "Last seen Dec 20, 2026, 7:01 PM · 35 minutes ago",
                tone: "muted",
              },
            ],
          },
        ],
      },
      {
        kind: "records",
        presentation: "timeline",
        empty: "No tracking events recorded.",
        rows: [
          {
            entity: null,
            id: null,
            key: "scan-latest",
            title: "Departed Sorting Facility",
            trailing: null,
            time: {
              kind: "local",
              value: "2026-12-20T09:33:01",
              timezone: null,
            },
            state: { kind: "done", label: "In transit" },
            sources: [{ icon: "shipment", label: "Parcel" }],
            lines: [{ text: "Example City, CA", tone: "muted" }],
          },
          {
            entity: null,
            id: null,
            key: "scan-origin",
            title: "Acceptance",
            trailing: null,
            time: {
              kind: "local",
              value: "2026-12-13T14:15",
              timezone: null,
            },
            state: { kind: "done", label: "Carrier possession" },
            badges: [{ label: "Carrier possession", tone: "muted" }],
            lines: [{ text: "Synthetic Origin", tone: "muted" }],
          },
        ],
      },
      {
        kind: "records",
        disclosureLabel: "Mail digest mentions (1)",
        empty: "No mail digest mentions.",
        rows: [
          {
            entity: null,
            id: null,
            key: "digest-1",
            title: "Outbound",
            trailing: null,
            time: { kind: "date", value: "2026-12-15" },
            lines: [
              {
                text: "Daily digest email",
                ref: { entity: "email", id: EMAIL_ID },
              },
            ],
          },
        ],
      },
      {
        kind: "records",
        disclosureLabel: "Retained observations (4)",
        empty: "No source evidence recorded.",
        rows: [
          {
            entity: null,
            id: null,
            key: "observation-1",
            title: "Retained page",
            trailing: null,
            time: { kind: "date", value: "2026-12-15" },
            lines: [],
          },
        ],
      },
    ],
  };

  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "entityReport.get") {
      return { ok: true, data: reportPayload };
    }
    if (operation === "observability.householdPulse") {
      return { ok: true, data: { data: { arriving: [] } } };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.useRealTimers();
});

describe("ShipmentTrackingSlot", () => {
  it("renders the Transit Spine header, conflict strip, day-grouped local times, and folded disclosures", async () => {
    render(
      <Unfolded>
        <ShipmentTrackingSlot record={makeRecord()} place={sectionPlace()} />
      </Unfolded>,
      {
        wrapper: harness.wrapper,
      },
    );

    await waitFor(() => {
      expect(screen.getByText(/Est\. Thu, Dec 24/)).toBeInTheDocument();
    });

    expect(
      screen.getByRole("list", { name: "Delivery progress: In transit" }),
    ).toBeInTheDocument();
    expect(screen.getByText("EX849201442AU")).toBeInTheDocument();
    expect(screen.getByText("Checked 36 minutes ago")).toBeInTheDocument();
    expect(screen.getByText(/Another estimate says/)).toBeInTheDocument();
    expect(screen.getByText("Shop")).toBeInTheDocument();

    // Day-grouped newest-first timeline with formatted local wall-clock times (never raw ISO).
    expect(screen.getByText("Newest first")).toBeInTheDocument();
    expect(screen.getByText("Departed Sorting Facility")).toBeInTheDocument();
    expect(screen.getByText("9:33 AM")).toBeInTheDocument();
    expect(screen.getByText("2:15 PM")).toBeInTheDocument();
    expect(screen.queryByText(/timezone unknown/i)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Search/i)).not.toBeInTheDocument();

    // Digests and raw observations stay collapsed behind disclosures even inside an Unfolded dossier.
    expect(
      screen.getByRole("button", { name: "Mail digest mentions (1)" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Retained observations (4)" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Outbound")).not.toBeInTheDocument();
  });

  it("includes the year when the estimated delivery date is outside the current household year", async () => {
    vi.setSystemTime(new Date("2027-01-15T12:00:00-08:00"));
    render(
      <Unfolded>
        <ShipmentTrackingSlot record={makeRecord()} place={sectionPlace()} />
      </Unfolded>,
      {
        wrapper: harness.wrapper,
      },
    );

    await waitFor(() => {
      expect(screen.getByText(/Est\. Dec 24, 2026/)).toBeInTheDocument();
    });
  });
});
