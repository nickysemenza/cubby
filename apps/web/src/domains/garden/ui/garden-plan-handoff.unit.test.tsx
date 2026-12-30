import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { gardenPlanRows } from "~/domains/garden/ui/garden-workbench";
import { PlantingsScheduleHandoff } from "~/domains/planting/ui/list-slots";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import type { AllEntityRecords } from "~/entity/hooks/use-all-entity-records";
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

  it("renders separate cited guide and recorded sections for a populated basil planting", () => {
    const plantId = testShortcode("plant", "basil");
    const planting = fromPartial<
      AllEntityRecords<"planting">["records"][number]
    >({
      fields: {
        expectedHarvest: fieldValueFixture(
          entityFieldEnvelopeSchemas.planting.list.shape.fields.shape
            .expectedHarvest,
          null,
        ),
        status: fieldValueFixture(
          entityFieldEnvelopeSchemas.planting.list.shape.fields.shape.status,
          "growing",
        ),
        expectedHarvestStart: fieldValueFixture(
          entityFieldEnvelopeSchemas.planting.list.shape.fields.shape
            .expectedHarvestStart,
          null,
        ),
      },
      id: testShortcode("planting", "basil"),
      plantId,
      displayName: "Example basil",
      locationId: testShortcode("location", "planter"),
      locationName: "Example planter",
      plannedWindow: null,
      season: { start: "2026-05-01", end: null },
      transplantedOn: null,
    });

    const rows = gardenPlanRows({
      year: 2026,
      plantings: [planting],
      plants: [{ id: plantId, gardenGuideKey: "basil" }],
    });

    expect(rows.map((row) => [row.name, row.depth])).toEqual([
      ["Cited guide windows", 0],
      ["Basil", 1],
      ["Sloat Garden Ctr", 2],
      ["Household plantings by current location", 0],
      ["Example planter", 1],
      ["Example basil", 2],
    ]);
    expect(rows[2]?.meta).toContain("Sloat Garden Center");
    expect(rows[2]?.segments[0]?.variant).toBe("reference");
    expect(rows[5]?.segments[0]?.variant).toBe("milestone");
  });
});
