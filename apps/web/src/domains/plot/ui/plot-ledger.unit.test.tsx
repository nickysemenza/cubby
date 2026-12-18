import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { PlotInspectTarget } from "./plot-canvas";
import { PlotLedger, type PlotLedgerState } from "./plot-ledger";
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
});
