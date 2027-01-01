import type { ReportBlock } from "@cubby/schemas/entity-report";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { householdPulseQueryOptions } from "~/domains/home/ui/household-pulse";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { CustomSectionPlace } from "~/entity/entity-detail/detail-slots";
import { PageLoadsProvider } from "~/entity/entity-detail/page/page-loads-context";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShipmentTrackingSlot } from "./shipment-tracking-slot";

const field = (value: string | null) => ({
  result: { kind: "resolved", decision: { outcome: { kind: "value", value } } },
});
const place: CustomSectionPlace = {
  surface: "page",
  rows: null,
  opening: "finished",
  anchor: (part) => part,
  onOpenAll: () => {},
  reportLoad: () => {},
};

function renderTracking(
  record: DetailRecordOf<"shipment">,
  blocks: ReportBlock[],
) {
  const harness = createBrowserTestHarness();
  const { queryKey } = householdPulseQueryOptions();
  harness.queryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
  harness.queryClient.setQueryData(queryKey, { data: null });
  render(
    <PageLoadsProvider
      value={{
        reportOf: () => ({
          report: { blocks },
          isPending: false,
          isError: false,
          isSuccess: true,
          error: null,
          refetch: () => {},
        }),
        recordsOf: () => undefined,
        chartOf: () => undefined,
        reportSectionLoad: () => {},
      }}
    >
      <ShipmentTrackingSlot record={record} place={place} />
    </PageLoadsProvider>,
    { wrapper: harness.wrapper },
  );
  return harness.dispose;
}

it("labels the actual tracking event independently of the later forecast", () => {
  const record = {
    id: "SHP-AAAA",
    fields: {
      deliveryStatus: field("delayed"),
      expectedDeliveryDate: field("2026-12-25"),
      expectedDeliveryWindow: field(null),
      lastEventDate: field("2026-12-25"),
    },
  } as unknown as DetailRecordOf<"shipment">;
  const dispose = renderTracking(record, [
    {
      kind: "records",
      presentation: "timeline",
      empty: "No tracking events recorded.",
      rows: [
        {
          entity: null,
          id: null,
          title: "Delay reported",
          trailing: null,
          time: { kind: "date", value: "2026-12-21" },
        },
      ],
    },
  ]);
  try {
    expect(screen.getByText(/Delayed · was .*Dec 25/u)).toBeVisible();
    expect(screen.getByText(/Last tracking event .*Dec 21/u)).toBeVisible();
  } finally {
    dispose();
  }
});

it("does not display the fallback forecast as a delivery date", () => {
  const record = {
    id: "SHP-AAAA",
    fields: {
      deliveryStatus: field("delivered"),
      expectedDeliveryDate: field(null),
      expectedDeliveryWindow: field(null),
      lastEventDate: field("2026-12-25"),
    },
  } as unknown as DetailRecordOf<"shipment">;
  const dispose = renderTracking(record, [
    {
      kind: "records",
      presentation: "timeline",
      empty: "No tracking events recorded.",
      rows: [],
    },
  ]);
  try {
    expect(screen.getAllByText("Delivered").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Delivered .*Dec 25/u)).toBeNull();
  } finally {
    dispose();
  }
});
