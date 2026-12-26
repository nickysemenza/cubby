import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { gardenPlanRows } from "~/domains/garden/ui/garden-workbench";
import { PlantingsScheduleHandoff } from "~/domains/planting/ui/list-slots";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

let disposeHarness: (() => void) | undefined;

afterEach(() => {
  disposeHarness?.();
  disposeHarness = undefined;
});

describe("PlantingsScheduleHandoff", () => {
  it("hands off to Garden Plan preserving year and bed without rendering a duplicate schedule grid", async () => {
    const bed = testShortcode("location", "bed-east");
    const harness = createBrowserTestHarness({
      initialPath: `/garden/plantings?view=schedule&year=2025&locationId=${bed}`,
    });
    disposeHarness = harness.dispose;

    render(
      <PlantingsScheduleHandoff
        search={{ year: "2025", locationId: bed }}
        navigate={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    const link = screen.getByRole("link", {
      name: /Open Garden plan \(2025\)/i,
    });
    expect(link).toHaveAttribute(
      "href",
      `/garden?mode=plan&year=2025&location=${bed}`,
    );
    expect(screen.queryByRole("grid")).toBeNull();

    await waitFor(() => {
      expect(harness.router.state.location.pathname).toBe("/garden");
      expect(harness.router.state.location.search).toMatchObject({
        mode: "plan",
        year: 2025,
        location: bed,
      });
    });
  });
});

describe("Garden plan rows with zero plantings", () => {
  it("keeps cited growing guides available even in an empty garden", () => {
    const rows = gardenPlanRows({
      year: 2026,
      plantings: [],
      plants: [],
    });

    expect(rows[0]).toMatchObject({
      id: "section:guide",
      name: "Cited guide windows",
    });
    expect(rows.some((row) => row.id.startsWith("guide:"))).toBe(true);
    expect(rows.some((row) => row.id === "section:recorded")).toBe(true);
    expect(rows.some((row) => row.id.startsWith("planting:"))).toBe(false);
  });
});
