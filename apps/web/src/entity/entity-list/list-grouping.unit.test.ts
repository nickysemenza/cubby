import type { GeneratedGroupChoice } from "@cubby/schemas/entity-projection-types";
import { describe, expect, it } from "vite-plus/test";

import { exactGroupedColumnIds } from "./list-grouping";

const choice = (
  key: string,
  overrides: Partial<GeneratedGroupChoice> = {},
): GeneratedGroupChoice => ({
  key,
  listed: true,
  label: key,
  icon: "tags",
  section: "core",
  noValueLabel: "None",
  reason: null,
  value: { kind: "column", column: key, options: null },
  filter: { columnId: key, noValue: true, subtree: null },
  levels: 0,
  levelReason: null,
  multiple: false,
  dateKind: null,
  buckets: [],
  ...overrides,
});

describe("exactGroupedColumnIds", () => {
  const fields = [
    { key: "productId", display: { columnId: null } },
    { key: "vendorId", display: { columnId: null } },
    { key: "status", display: { columnId: null } },
    { key: "seenOn", display: { columnId: null } },
    { key: "tags", display: { columnId: null } },
    { key: "displayName", display: { columnId: null } },
  ];
  const grouping = [
    choice("productId", {
      value: {
        kind: "record",
        steps: [],
        target: "product",
        titleColumn: "name",
      },
    }),
    choice("vendorId", {
      value: {
        kind: "record",
        steps: [],
        target: "vendor",
        titleColumn: "name",
      },
    }),
    choice("status"),
    choice("seenOn", { dateKind: "date", buckets: ["month", "year"] }),
    choice("tags", {
      multiple: true,
      value: {
        kind: "record",
        steps: [],
        target: "product",
        titleColumn: "name",
      },
    }),
    choice("category", {
      levels: 3,
      value: {
        kind: "record",
        steps: [],
        target: "productCategory",
        titleColumn: "name",
      },
    }),
  ];

  it("hides exact single-valued record-reference grouped columns", () => {
    expect(
      exactGroupedColumnIds(
        [{ key: "productId" }],
        grouping,
        fields,
        "displayName",
      ),
    ).toEqual(["productId"]);
  });

  it("keeps enum/status, bucketed dates, hierarchy levels, multi-valued columns, and the identity column", () => {
    expect(
      exactGroupedColumnIds(
        [
          { key: "status" },
          { key: "seenOn", bucket: "month" },
          { key: "tags" },
          { key: "category", level: 1 },
        ],
        grouping,
        fields,
        "displayName",
      ),
    ).toEqual([]);

    expect(
      exactGroupedColumnIds(
        [{ key: "productId" }],
        grouping,
        fields,
        "productId",
      ),
    ).toEqual([]);
  });
});
