import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { PlotInspectTarget } from "./plot-canvas";
import { PlotLedger, type PlotLedgerState } from "./plot-ledger";
import { pathNodeKey } from "./plot-ledger-model";
import { data, series } from "./plot-readout.fixtures";

function sampleHierarchicalData() {
  return data([
    series({
      id: "r0:__rollup__",
      role: "rollup",
      metric: "shipment.count",
      unit: "count",
      countNoun: ["shipment", "shipments"],
      label: "All shipments",
      values: [10, 20, 5],
      total: 35,
      count: 35,
    }),
    series({
      id: "r0:carrier_a",
      role: "rollup",
      metric: "shipment.count",
      unit: "count",
      countNoun: ["shipment", "shipments"],
      label: "Carrier A",
      path: [{ dimension: "carrier", key: "carrier_a", label: "Carrier A" }],
      values: [7, 14, 3],
      total: 24,
      count: 24,
      rank: 0,
    }),
    series({
      id: "r0:carrier_a/delivered",
      metric: "shipment.count",
      unit: "count",
      countNoun: ["shipment", "shipments"],
      label: "Delivered",
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "delivered", label: "Delivered" },
      ],
      values: [6, 12, 2],
      total: 20,
      count: 20,
      rank: 0,
    }),
    series({
      id: "r0:carrier_b",
      role: "rollup",
      metric: "shipment.count",
      unit: "count",
      countNoun: ["shipment", "shipments"],
      label: "Carrier B",
      path: [{ dimension: "carrier", key: "carrier_b", label: "Carrier B" }],
      values: [3, 6, 2],
      total: 11,
      count: 11,
      rank: 1,
    }),
  ]);
}

describe("PlotLedger", () => {
  it("expands hierarchy, searches rows, flips axes, and fires cell/row drills", () => {
    const inspected: PlotInspectTarget[] = [];
    render(
      <PlotLedger
        data={sampleHierarchicalData()}
        onInspect={(target) => inspected.push(target)}
      />,
    );

    // Collapsed by default: parent subtotal visible, child hidden.
    expect(screen.getByText("Carrier A")).toBeTruthy();
    expect(screen.queryByText("Delivered")).toBeNull();

    // Expand Carrier A.
    fireEvent.click(screen.getByRole("button", { name: "Expand Carrier A" }));
    expect(screen.getByText("Delivered")).toBeTruthy();

    // Drill into a specific period cell.
    fireEvent.click(
      screen.getByRole("button", { name: "Delivered, 2030-02: 12" }),
    );
    expect(inspected).toHaveLength(1);
    const firstInspect = inspected[0];
    if (!firstInspect) throw new Error("expected first inspect target");
    expect(firstInspect.series.id).toBe("r0:carrier_a/delivered");
    expect(firstInspect.bucketIndex).toBe(1);
    expect(firstInspect.bucket?.key).toBe("2030-02");
    expect(firstInspect.value).toBe(12);

    // Drill into whole-window Total cell on a subtotal row.
    fireEvent.click(
      screen.getByRole("button", { name: "Carrier A, Total: 24" }),
    );
    expect(inspected).toHaveLength(2);
    const secondInspect = inspected[1];
    if (!secondInspect) throw new Error("expected second inspect target");
    expect(secondInspect.series.id).toBe("r0:carrier_a");
    expect(secondInspect.bucketIndex).toBeNull();
    expect(secondInspect.value).toBe(24);

    // Search filters to matching branch.
    const search = screen.getByRole("searchbox", {
      name: "Search ledger rows",
    });
    fireEvent.change(search, { target: { value: "Carrier B" } });
    expect(screen.getByText("Carrier B")).toBeTruthy();
    expect(screen.queryByText("Carrier A")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("Carrier A")).toBeTruthy();

    // Flip axes moves Period into column header 0.
    fireEvent.click(screen.getByRole("button", { name: "Flip axes" }));
    expect(screen.getByRole("columnheader", { name: "Period" })).toBeTruthy();
  });

  it("says how much of a category total is only suggested, in both layouts", () => {
    render(
      <PlotLedger
        data={data([
          series({ meta: { suggestedCents: 6600 } }),
          series({ id: "t", label: "Confirmed", breakdownKey: "b" }),
        ])}
      />,
    );
    const note = "includes $66 suggested by AI";
    expect(screen.getAllByText(note)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Flip axes" }));
    expect(screen.getAllByText(note)).toHaveLength(1);
  });

  it("marks a change whose earlier period rests on suggestions, in both layouts", () => {
    render(
      <PlotLedger
        data={data([
          series({ compareTotal: 50_000, meta: { compareSuggested: true } }),
          series({
            id: "t",
            label: "Confirmed",
            breakdownKey: "b",
            compareTotal: 100,
          }),
        ])}
      />,
    );
    const note = "includes AI suggestions";
    expect(screen.getAllByText(note)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Flip axes" }));
    expect(screen.getAllByText(note)).toHaveLength(1);
  });

  it("paginates long datasets and emits controlled state updates", () => {
    const manySeries = Array.from({ length: 5 }, (_, idx) =>
      series({
        id: `s${idx}`,
        label: `Group ${idx + 1}`,
        breakdownKey: `g${idx}`,
        breakdownLabel: `Group ${idx + 1}`,
        rank: idx,
        values: [idx + 1, idx + 2, idx + 3],
        total: (idx + 2) * 3,
      }),
    );

    const onStateChange = vi.fn<(next: PlotLedgerState) => void>();
    render(
      <PlotLedger
        data={data(manySeries)}
        pageSize={2}
        onStateChange={onStateChange}
      />,
    );

    expect(screen.getByText("Group 1")).toBeTruthy();
    expect(screen.getByText("Group 2")).toBeTruthy();
    expect(screen.queryByText("Group 3")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Group 3")).toBeTruthy();
    expect(screen.queryByText("Group 1")).toBeNull();
    expect(onStateChange).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1 }),
    );
  });

  it("expands and collapses flipped dimension columns with keyboard access, truthful subtotals, and URL-compatible expandedKeys", () => {
    const hierarchical = data([
      series({
        id: "r0:__rollup__",
        role: "rollup",
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label: "All shipments",
        values: [10, 20, 5],
        total: 35,
        count: 35,
      }),
      series({
        id: "r0:carrier_a",
        role: "rollup",
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label: "Carrier A",
        path: [{ dimension: "carrier", key: "carrier_a", label: "Carrier A" }],
        values: [7, 14, 3],
        total: 24,
        count: 24,
        rank: 0,
      }),
      series({
        id: "r0:carrier_a/delivered",
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label: "Delivered",
        path: [
          { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
          { dimension: "status", key: "delivered", label: "Delivered" },
        ],
        values: [6, 12, 2],
        total: 20,
        count: 20,
        rank: 0,
      }),
      series({
        id: "r0:carrier_b",
        role: "rollup",
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label: "Carrier B",
        path: [{ dimension: "carrier", key: "carrier_b", label: "Carrier B" }],
        values: [3, 6, 2],
        total: 11,
        count: 11,
        rank: 1,
      }),
      series({
        id: "r0:carrier_b/open",
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label: "In transit",
        path: [
          { dimension: "carrier", key: "carrier_b", label: "Carrier B" },
          { dimension: "status", key: "open", label: "In transit" },
        ],
        values: [3, 6, 2],
        total: 11,
        count: 11,
        rank: 1,
      }),
    ]);

    const carrierAKey = pathNodeKey("r0", [
      { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
    ]);
    const inspected: PlotInspectTarget[] = [];
    const onStateChange = vi.fn<(next: PlotLedgerState) => void>();

    render(
      <PlotLedger
        data={hierarchical}
        defaultState={{ flipped: true }}
        onInspect={(target) => inspected.push(target)}
        onStateChange={onStateChange}
      />,
    );

    // Sticky corner Period header and sticky row headers are present.
    const periodHeader = screen.getByRole("columnheader", { name: "Period" });
    expect(periodHeader.className).toContain("sticky");
    expect(periodHeader.className).toContain("left-0");

    // Collapsed by default: parent subtotal columns shown, leaf columns hidden.
    expect(
      screen.getByRole("button", { name: "Expand Carrier A" }),
    ).toBeTruthy();
    expect(screen.queryByText("Carrier A › Delivered")).toBeNull();

    // Keyboard ArrowRight on column header expands Carrier A.
    const carrierAHeader = screen
      .getByRole("button", { name: "Expand Carrier A" })
      .closest("th");
    if (!carrierAHeader) throw new Error("expected Carrier A columnheader");
    fireEvent.keyDown(carrierAHeader, { key: "ArrowRight" });
    expect(screen.getByText("Carrier A › Delivered")).toBeTruthy();
    expect(onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ expandedKeys: [carrierAKey] }),
    );

    // Drill into a flipped leaf cell.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Carrier A › Delivered, 2030-02: 12",
      }),
    );
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.series.id).toBe("r0:carrier_a/delivered");
    expect(inspected[0]?.bucketIndex).toBe(1);
    expect(inspected[0]?.value).toBe(12);

    // Keyboard ArrowLeft collapses Carrier A back to subtotal only.
    fireEvent.keyDown(carrierAHeader, { key: "ArrowLeft" });
    expect(screen.queryByText("Carrier A › Delivered")).toBeNull();

    // Expand all -> ['*'], then collapse Carrier A -> ['*', carrierAKey].
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(screen.getByText("Carrier A › Delivered")).toBeTruthy();
    expect(screen.getByText("Carrier B › In transit")).toBeTruthy();
    expect(onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ expandedKeys: ["*"] }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Collapse Carrier A" }));
    expect(screen.queryByText("Carrier A › Delivered")).toBeNull();
    expect(screen.getByText("Carrier B › In transit")).toBeTruthy();
    expect(onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ expandedKeys: ["*", carrierAKey] }),
    );
  });

  it("never fabricates non-additive subtotals in flipped mode when server subtotal is absent", () => {
    const nonAdditive = data([
      series({
        id: "p50:a/del",
        metric: "shipment.order_to_delivery_p50_days",
        unit: "days",
        aggregation: "p50",
        additive: false,
        label: "Delivered",
        path: [
          { dimension: "carrier", key: "a", label: "Carrier A" },
          { dimension: "status", key: "del", label: "Delivered" },
        ],
        values: [3.2, 4.1, 2.5],
        total: 3.6,
      }),
      series({
        id: "p50:a/late",
        metric: "shipment.order_to_delivery_p50_days",
        unit: "days",
        aggregation: "p50",
        additive: false,
        label: "Delayed",
        path: [
          { dimension: "carrier", key: "a", label: "Carrier A" },
          { dimension: "status", key: "late", label: "Delayed" },
        ],
        values: [7.5, 8.0, 6.2],
        total: 7.4,
      }),
    ]);

    render(<PlotLedger data={nonAdditive} defaultState={{ flipped: true }} />);

    // Collapsed parent has no server subtotal -> shows '—', never sums 3.6 + 7.4.
    expect(screen.queryByText("11.0d")).toBeNull();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(4);

    // Expanding reveals exact leaf values.
    fireEvent.click(screen.getByRole("button", { name: "Expand Carrier A" }));
    expect(screen.getByText("Carrier A › Delivered")).toBeTruthy();
    expect(screen.getByText("Carrier A › Delayed")).toBeTruthy();
  });

  it("bounds DOM columns via paging and supports whole-dataset sort, search, and period ordering in flipped mode", () => {
    const buckets = [
      {
        key: "2030-01",
        start: "2030-01-01",
        end: "2030-01-31",
        label: "2030-01",
        isPartial: false,
      },
      {
        key: "2030-02",
        start: "2030-02-01",
        end: "2030-02-28",
        label: "2030-02",
        isPartial: false,
      },
      {
        key: "2030-03",
        start: "2030-03-01",
        end: "2030-03-31",
        label: "2030-03",
        isPartial: false,
      },
      {
        key: "2030-04",
        start: "2030-04-01",
        end: "2030-04-30",
        label: "2030-04",
        isPartial: false,
      },
    ];
    const manySeries = Array.from({ length: 40 }, (_, idx) => {
      const n = idx + 1;
      const label = `Group ${String(n).padStart(2, "0")}`;
      return series({
        id: `s${n}`,
        metric: "shipment.count",
        unit: "count",
        countNoun: ["shipment", "shipments"],
        label,
        breakdownKey: `g${n}`,
        breakdownLabel: label,
        rank: idx,
        values: [n, n * 2, n * 3, n * 4],
        total: n * 10,
      });
    });

    const inspected: PlotInspectTarget[] = [];
    render(
      <PlotLedger
        data={{ ...data(manySeries), buckets }}
        defaultState={{ flipped: true }}
        pageSize={2}
        columnPageSize={3}
        onInspect={(target) => inspected.push(target)}
      />,
    );

    // Only 3 data columns + 1 Period header are mounted (DOM bounded, not 40 columns).
    expect(screen.getAllByRole("columnheader")).toHaveLength(4);
    expect(screen.getByText("Group 01")).toBeTruthy();
    expect(screen.getByText("Group 03")).toBeTruthy();
    expect(screen.queryByText("Group 04")).toBeNull();
    expect(screen.queryByText("Group 40")).toBeNull();

    // Accessible column pagination advances to columns 4–6.
    const colNav = screen.getByRole("navigation", {
      name: "Column pagination",
    });
    expect(within(colNav).getByText("Columns 1–3 of 40")).toBeTruthy();
    fireEvent.click(
      within(colNav).getByRole("button", { name: "Next column page" }),
    );
    expect(screen.getByText("Group 04")).toBeTruthy();
    expect(screen.queryByText("Group 01")).toBeNull();

    // Whole-dataset sort by Total brings Group 40, 39, 38 to page 0.
    fireEvent.click(
      screen.getByRole("button", { name: "Sort columns by Total" }),
    );
    expect(screen.getByText("Group 40")).toBeTruthy();
    expect(screen.getByText("Group 39")).toBeTruthy();
    expect(screen.getByText("Group 38")).toBeTruthy();
    expect(screen.queryByText("Group 01")).toBeNull();

    // Reversing Period order shows 2030-04 first and drills with true bucketIndex 3.
    fireEvent.click(screen.getByRole("button", { name: "Period" }));
    expect(
      screen.getByRole("button", { name: "Sort columns by 2030-04" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Group 40, 2030-04: 160" }),
    );
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.series.id).toBe("s40");
    expect(inspected[0]?.bucketIndex).toBe(3);
    expect(inspected[0]?.bucket?.key).toBe("2030-04");
    expect(inspected[0]?.value).toBe(160);

    // Whole-dataset search finds Group 07 even though it is off-page.
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search ledger rows" }),
      { target: { value: "Group 07" } },
    );
    expect(screen.getByText("Group 07")).toBeTruthy();
    expect(screen.queryByText("Group 40")).toBeNull();
  });

  it("exports full unsampled CSV regardless of paging, search, or collapsed state", async () => {
    let capturedBlob: Blob | null = null;
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation((obj) => {
        capturedBlob = obj as Blob;
        return "blob:ledger-test";
      });
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    try {
      render(
        <PlotLedger
          data={sampleHierarchicalData()}
          pageSize={1}
          columnPageSize={1}
          defaultState={{ flipped: true, search: "Carrier B" }}
        />,
      );

      // Only Carrier B is visible on screen right now.
      expect(screen.getByText("Carrier B")).toBeTruthy();
      expect(screen.queryByText("Carrier A")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));

      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      if (!capturedBlob) throw new Error("expected CSV blob");
      const csvText = await (capturedBlob as Blob).text();

      // Contains every bucket and every series (unsampled & unpaged), with disambiguated path label.
      expect(csvText).toContain("All shipments (count)");
      expect(csvText).toContain("Carrier A (count)");
      expect(csvText).toContain("Carrier A › Delivered (count)");
      expect(csvText).toContain("Carrier B (count)");
      expect(csvText).toContain("2030-01");
      expect(csvText).toContain("2030-02");
      expect(csvText).toContain("2030-03");
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });
});
