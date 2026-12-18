import type {
  PlotShipmentRowsInput,
  PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShipmentExploreEvidence } from "./shipment-explore-evidence";
import {
  buildShipmentRowsQueryInput,
  encodeShippingRowsInput,
  OTHER_CARRIER_KEY,
  parseShippingRowsParam,
  UNKNOWN_CARRIER_KEY,
} from "./shipment-timing-model";

function buildSyntheticRowsOutput(
  input: PlotShipmentRowsInput,
): PlotShipmentRowsOutput {
  const shipmentId = testShortcode("shipment", "SHP-101");
  const merchantId = testShortcode("vendor", "VND-MRC1");
  const isUnknown = input.carrier === UNKNOWN_CARRIER_KEY;
  const carrierId = isUnknown
    ? null
    : input.carrier === OTHER_CARRIER_KEY || !input.carrier
      ? testShortcode("vendor", "VND-OTH1")
      : input.carrier;
  const carrierName = isUnknown
    ? "Unknown carrier"
    : input.carrier === OTHER_CARRIER_KEY
      ? "Regional Parcel"
      : "Carrier Alpha";

  return {
    basis: input.basis,
    unit: input.basis === "carrier" ? "hours" : "days",
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    totalCohort: 3,
    eligibleCount: 2,
    excludedCount: 1,
    legacyTimeBasisCount: 0,
    p50: 4,
    p90: 7,
    exclusions: [{ reason: "label_only", count: 1 }],
    filteredTotal: 1,
    page: input.page,
    pageSize: input.pageSize,
    rows: [
      {
        shipmentId,
        shipmentName: "Synthetic Parcel 1",
        cohortDate: input.dateFrom,
        orderDate: input.dateFrom,
        purchaseId: null,
        dispatchDate: input.dateFrom,
        dispatchSourceKind: "vendor_shipped",
        dispatchTimeBasis: "stated_event",
        carrierScanAt: null,
        carrierScanDate: null,
        deliveredAt: null,
        deliveredDate: input.dateTo,
        status: "delivered",
        carrierId,
        carrierName,
        carrierLogoUrl: null,
        merchantId,
        merchantName: "Merchant One",
        merchantLogoUrl: null,
        merchantCount: 1,
        eligible: input.inclusion !== "excluded",
        elapsed: input.inclusion === "excluded" ? null : 4,
        exclusionReason: input.inclusion === "excluded" ? "label_only" : null,
        legacyTimeBasis: false,
      },
    ],
  };
}

function StatefulHarness({ initialEncoded }: { initialEncoded: string }) {
  const [encoded, setEncoded] = useState<string | undefined>(initialEncoded);
  if (!encoded) {
    return <div data-testid="dismissed">Dismissed</div>;
  }
  return (
    <div>
      <ShipmentExploreEvidence encoded={encoded} onChange={setEncoded} />
      <output data-testid="encoded-state">{encoded}</output>
    </div>
  );
}

describe("ShipmentExploreEvidence", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
  });

  function setupHarness() {
    const requests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        requests.push(typed);
        return {
          ok: true,
          data: buildSyntheticRowsOutput(typed),
        };
      }
      throw new Error(`Unexpected operation in test: ${operationId}`);
    });
    return { ...harness, requests };
  }

  it("queries exact Unknown carrier row scope, labels independent delivery window, links to Shipment insights, and dismisses", async () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const initialInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: UNKNOWN_CARRIER_KEY,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    const encoded = encodeShippingRowsInput(initialInput)!;

    render(
      <Wrapper>
        <StatefulHarness initialEncoded={encoded} />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Synthetic Parcel 1")).toBeTruthy();
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(initialInput);
    expect(
      screen.getAllByText(/Original delivery window · independent of charts/i)
        .length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Carrier: Unknown carrier/i).length,
    ).toBeGreaterThan(0);

    const reportLink = screen.getByRole("link", {
      name: /Open Shipment insights/i,
    });
    const href = reportLink.getAttribute("href");
    expect(href).toContain("/shipments/insights?");
    const params = new URL(href!, "https://example.test").searchParams;
    expect(params.get("from")).toBe("2026-03-01");
    expect(params.get("to")).toBe("2026-03-31");
    expect(params.get("carrier")).toBe(UNKNOWN_CARRIER_KEY);

    fireEvent.click(
      screen.getByRole("button", { name: /Dismiss shipping evidence/i }),
    );
    expect(screen.getByTestId("dismissed")).toBeTruthy();
  });

  it("preserves excludeCarriers for Other across sorting updates via onChange", async () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const topCarrierA = testShortcode("vendor", "VND-TOP1");
    const topCarrierB = testShortcode("vendor", "VND-TOP2");
    const otherInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "notice",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [topCarrierA, topCarrierB],
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });

    render(
      <Wrapper>
        <StatefulHarness
          initialEncoded={encodeShippingRowsInput(otherInput)!}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Synthetic Parcel 1")).toBeTruthy();
    });
    expect(requests[0]?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(requests[0]?.excludeCarriers).toEqual([topCarrierA, topCarrierB]);
    expect(
      screen.getByText(/Carrier: Other carriers \(excluding 2 top named\)/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Elapsed/i }));

    await waitFor(() => {
      const updated = parseShippingRowsParam(
        screen.getByTestId("encoded-state").textContent ?? "",
      );
      expect(updated?.sortBy).toBe("elapsed");
      expect(updated?.carrier).toBe(OTHER_CARRIER_KEY);
      expect(updated?.excludeCarriers).toEqual([topCarrierA, topCarrierB]);
    });
  });

  it("fails closed without issuing a query when encoded shippingRows is invalid", () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const onChange = vi.fn();

    render(
      <Wrapper>
        <ShipmentExploreEvidence encoded='{"bad":true}' onChange={onChange} />
      </Wrapper>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Invalid shipping evidence scope/i)).toBeTruthy();
    expect(requests).toHaveLength(0);

    fireEvent.click(
      screen.getByRole("button", { name: /Dismiss shipping evidence/i }),
    );
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});
