import { entitySchema } from "@cubby/schemas/entity";
import { testShortcode } from "@cubby/schemas/testing";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";
import { describe, expect, it, vi } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { resolveDateRange } from "~/lib/date-range-presets";

import {
  drilledGroupBy,
  groupDrillStep,
  groupPathFilters,
  withGroupFilters,
  withoutGroupDrill,
} from "./entity-list/group-drill-down";
import { getEntityFilters } from "./filter-manifest";
import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
  FILTER_NONE,
} from "./filters";
import { entityMetadata } from "./metadata";

const queryClient = await metadataQueryClient();

const rangeSpec = (entity: string, columnId: string) => {
  const spec = getEntityFilters(queryClient, entitySchema.parse(entity)).find(
    (candidate) => candidate.columnId === columnId,
  );
  if (spec?.expand === undefined)
    throw new Error(`${entity}.${columnId} has no preset expander`);
  return spec;
};
const expand = (entity: string, columnId: string, preset: string) =>
  rangeSpec(entity, columnId).expand?.(preset);

describe("declared range presets", () => {
  it("anchors inclusive task presets on the household day at UTC midnight", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-04T07:30:00Z"));
      expect(expand("task", "dueDate", "overdue")).toEqual({
        dueTo: "2026-01-03",
      });
      expect(expand("task", "dueDate", "week")).toEqual({
        dueFrom: "2025-12-28",
        dueTo: "2026-01-03",
      });
      expect(expand("task", "dueDate", "30d")).toEqual({
        dueFrom: "2026-01-03",
        dueTo: "2026-02-02",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps cost presence sentinels distinct from the amount buckets", () => {
    // `?cost=has` / `?cost=none` bookmarks predate the buckets sharing this
    // control; they write `costPresenceFilter` and nothing else.
    expect(expand("expense", "cost", "has")).toEqual({
      costPresenceFilter: "has",
    });
    expect(expand("expense", "cost", "none")).toEqual({
      costPresenceFilter: "none",
    });
    expect(expand("expense", "cost", "gte500")).toEqual({ costMin: 500 });
  });

  it("resolves credits to an upper bound of zero, never a positive floor", () => {
    // Credits are real in this ledger (refunds, price adjustments); a `costMin`
    // here would silently invert the filter.
    expect(expand("expense", "cost", "credits")).toEqual({ costMax: 0 });
    expect(expand("financialTransaction", "amount", "credits")).toEqual({
      amountMax: 0,
    });
    expect(expand("purchase", "expenseTotal", "nonpositive")).toEqual({
      expenseTotalMax: 0,
    });
  });
});

describe("resolveDateRange", () => {
  it.each([
    ["1m", "2026-02-28"],
    ["30d", "2026-03-01"],
    ["90d", "2025-12-31"],
    ["ytd", "2026-01-01"],
    ["1y", "2025-03-31"],
  ])("resolves %s into inclusive household dates", (preset, dateFrom) => {
    expect(resolveDateRange(preset, "2026-03-31")).toEqual({
      dateFrom,
      dateTo: "2026-03-31",
    });
  });
  it("maps typed groups to exact calendar and record predicates", () => {
    // The deadline filter uses dueEndDate ?? dueDate; a start-date group
    // must not bind to that different expression merely by columnId.
    const dueStart = groupPathFilters(
      {
        groupBy: [{ key: "dueDate", bucket: "day" }],
        grouping: entityMetadata(queryClient, "task").listFields.grouping,
        fields: getEntityFilters(queryClient, "task"),
        groups: [],
      },
      ["2026-03-08"],
    );
    expect(dueStart?.some(({ id }) => id === "dueDate")).not.toBe(true);
    expect(resolveDateRange("1m", "2024-03-31")).toEqual({
      dateFrom: "2024-02-29",
      dateTo: "2024-03-31",
    });
    expect(resolveDateRange("1y", "2024-02-29")).toEqual({
      dateFrom: "2023-02-28",
      dateTo: "2024-02-29",
    });
    const fields = getEntityFilters(queryClient, "product");
    for (const [bucket, start, end] of [
      ["day", "2026-03-08", "2026-03-08"],
      ["week", "2026-03-02", "2026-03-08"],
      ["month", "2024-02-01", "2024-02-29"],
      ["quarter", "2026-01-01", "2026-03-31"],
      ["year", "2024-01-01", "2024-12-31"],
    ] as const) {
      const drilled = groupPathFilters(
        {
          groupBy: [{ key: "createdAt", bucket }],
          grouping: entityMetadata(queryClient, "product").listFields.grouping,
          fields,
          groups: [],
        },
        [start],
      );
      expect(drilled).toBeDefined();
      expect(
        buildFiltersFromManifest(
          fields,
          filterGetterFromColumnFilters(drilled ?? []),
        ),
      ).toEqual({
        createdFrom: start,
        createdTo: end,
      });
    }
    const missingDate = groupPathFilters(
      {
        groupBy: [{ key: "purchaseDate", bucket: "month" }],
        grouping: entityMetadata(queryClient, "product").listFields.grouping,
        fields,
        groups: [],
      },
      [FILTER_NONE],
    );
    expect(missingDate).toBeDefined();
    expect(
      buildFiltersFromManifest(
        fields,
        filterGetterFromColumnFilters(missingDate ?? []),
      ),
    ).toEqual({ purchaseDatePresenceFilter: "none" });
    const booleanFields = getEntityFilters(queryClient, "ingredient");
    for (const value of ["true", "false"]) {
      const drilled = groupPathFilters(
        {
          groupBy: [{ key: "usuallyOnHand" }],
          grouping: entityMetadata(queryClient, "ingredient").listFields
            .grouping,
          fields: booleanFields,
          groups: [],
        },
        [value],
      );
      expect(drilled).toBeDefined();
      expect(
        buildFiltersFromManifest(
          booleanFields,
          filterGetterFromColumnFilters(drilled ?? []),
        ),
      ).toEqual({ usuallyOnHand: value === "true" });
    }
    const projectId = testShortcode("project", "PRJ-4K7M");
    const taskFields = getEntityFilters(queryClient, "task");
    const noSubject = groupPathFilters(
      {
        groupBy: [{ key: "subjectProductId" }],
        grouping: entityMetadata(queryClient, "task").listFields.grouping,
        fields: taskFields,
        groups: [],
      },
      [FILTER_NONE],
    );
    expect(noSubject).toBeDefined();
    expect(
      buildFiltersFromManifest(
        taskFields,
        filterGetterFromColumnFilters(noSubject ?? []),
      ),
    ).toEqual({ subjectProductIdPresenceFilter: "none" });
    // A task's effective trade has an exact No value, so its section drills.
    const noTrade = groupPathFilters(
      {
        groupBy: [{ key: "trade" }],
        grouping: entityMetadata(queryClient, "task").listFields.grouping,
        fields: taskFields,
        groups: [],
      },
      [FILTER_NONE],
    );
    expect(
      buildFiltersFromManifest(
        taskFields,
        filterGetterFromColumnFilters(noTrade ?? []),
      ),
    ).toEqual({ tradePresenceFilter: "none" });
    const unknownFlag = groupPathFilters(
      {
        groupBy: [{ key: "usdaUnavailable" }],
        grouping: entityMetadata(queryClient, "product").listFields.grouping,
        fields,
        groups: [],
      },
      [FILTER_NONE],
    );
    expect(unknownFlag).toBeDefined();
    expect(
      buildFiltersFromManifest(
        fields,
        filterGetterFromColumnFilters(unknownFlag ?? []),
      ),
    ).toEqual({ usdaUnavailablePresenceFilter: "none" });
    const recipeFields = getEntityFilters(queryClient, "recipe");
    for (const value of ["true", "false"]) {
      const drilled = groupPathFilters(
        {
          groupBy: [{ key: "meals" }],
          grouping: entityMetadata(queryClient, "recipe").listFields.grouping,
          fields: recipeFields,
          groups: [],
        },
        [value],
      );
      expect(drilled).toBeDefined();
      expect(
        buildFiltersFromManifest(
          recipeFields,
          filterGetterFromColumnFilters(drilled ?? []),
        ),
      ).toEqual({ mealPresenceFilter: value === "true" ? "has" : "none" });
    }
    for (const subtree of [false, true]) {
      const path = [projectId];
      const drilled = groupPathFilters(
        {
          groupBy: [{ key: "related:product.projects", level: 1 }],
          grouping: entityMetadata(queryClient, "product").listFields.grouping,
          fields,
          groups: [
            {
              key: JSON.stringify(path),
              path,
              label: "Example project",
              count: 1,
              parentCount: 1,
              fraction: 1,
              overlapping: false,
              subtree,
            },
          ],
        },
        path,
      );
      expect(drilled).toBeDefined();
      expect(
        buildFiltersFromManifest(
          fields,
          filterGetterFromColumnFilters(drilled ?? []),
        ),
      ).toEqual({
        projectId: [projectId],
        ...(subtree ? { projectIdIncludeDescendants: true } : {}),
      });
    }
  });
  it("drills a hierarchy section one level deeper and back with other filters kept", () => {
    const locationId = testShortcode("location", "LOC-4K7M");
    const fields = getEntityFilters(queryClient, "inventory");
    const grouping = entityMetadata(queryClient, "inventory").listFields
      .grouping;
    const groupBy = [
      { key: "location", level: 1 },
      { key: "placement" },
    ] as const;
    const section = (subtree: boolean) => ({
      key: JSON.stringify([locationId]),
      path: [locationId],
      label: "Garage",
      count: 3,
      parentCount: 3,
      fraction: 1,
      overlapping: false,
      subtree,
    });
    const context = (subtree: boolean) => ({
      groupBy: [...groupBy],
      grouping,
      fields,
      groups: [section(subtree)],
    });
    // A node counting its subtree opens onto its children; the node alone,
    // "no value" and a flat dimension stay where they are.
    expect(drilledGroupBy(context(true), [locationId])).toEqual([
      { key: "location", level: 2 },
      { key: "placement" },
    ]);
    expect(drilledGroupBy(context(false), [locationId])).toBeUndefined();
    expect(drilledGroupBy(context(true), [FILTER_NONE])).toBeUndefined();
    expect(
      drilledGroupBy(
        { ...context(true), groupBy: [{ key: "location", level: 3 }] },
        [locationId],
      ),
    ).toBeUndefined();

    const before = [
      { id: "placement", value: ["stock"] },
      { id: "locationId", value: [testShortcode("location", "LOC-2M9P")] },
    ];
    const drilled = groupPathFilters(context(true), [locationId]) ?? [];
    const step = groupDrillStep(
      "Garage",
      groupBy,
      drilledGroupBy(context(true), [locationId]) ?? [],
      before,
      drilled,
    );
    const after = [
      ...withGroupFilters(before, drilled),
      { id: "ownershipMode", value: ["owned"] },
    ];
    expect(
      buildFiltersFromManifest(fields, filterGetterFromColumnFilters(after)),
    ).toEqual({
      locationIdFilter: [locationId],
      ownershipMode: ["owned"],
      placementFilter: ["stock"],
    });
    // Back restores the drilled column and keeps filters set since.
    expect(withoutGroupDrill(after, step)).toEqual([
      { id: "placement", value: ["stock"] },
      { id: "ownershipMode", value: ["owned"] },
      { id: "locationId", value: [testShortcode("location", "LOC-2M9P")] },
    ]);
    expect(step.previousGroupBy).toEqual(groupBy);
  });
  it("preserves the Multiple merchants sentinel on merchantGroupId without broadening vendorId", () => {
    const fields = getEntityFilters(queryClient, "shipment");
    const drilled = groupPathFilters(
      {
        groupBy: [{ key: "merchantGroupId" }],
        grouping: entityMetadata(queryClient, "shipment").listFields.grouping,
        fields,
        groups: [],
      },
      [SHIPMENT_MULTIPLE_MERCHANTS_KEY],
    );
    expect(drilled).toEqual([
      { id: "merchantGroupId", value: [SHIPMENT_MULTIPLE_MERCHANTS_KEY] },
    ]);
    expect(
      buildFiltersFromManifest(
        fields,
        filterGetterFromColumnFilters(drilled ?? []),
      ),
    ).toEqual({
      merchantGroupId: [SHIPMENT_MULTIPLE_MERCHANTS_KEY],
    });
    expect(
      buildFiltersFromManifest(
        fields,
        filterGetterFromColumnFilters([
          { id: "vendorId", value: [SHIPMENT_MULTIPLE_MERCHANTS_KEY] },
        ]),
      ),
    ).toEqual({
      vendorId: [UNRESOLVABLE_ENTITY_FILTER],
    });
  });
  it("anchors today to the household day across UTC midnight", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T04:00:00Z"));
      expect(resolveDateRange("ytd")).toEqual({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
