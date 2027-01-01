import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";

import type { ListRenderer, ListRowOf } from "../list-renderer-types";

type RunRow = ListRowOf<"run">;

const costLabel = (row: RunRow) => {
  // Folded table rows have no fields, and projected reads can omit the label.
  const label = row.fields?.chargedCostLabel;
  return label ? fieldValueOf(label) : null;
};

const aiCost: ListRenderer<"run"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor(costLabel, {
        id: "chargedCost",
        header: "AI cost",
        enableSorting: false,
        meta: attachCubbyColumnMeta<RunRow>({
          className: "w-28",
        }),
        cell: ({ getValue }) => (
          <span className="tabular-nums">{getValue()}</span>
        ),
      }),
    );
  });

export const runListRenderers = {
  "run-ai-cost": aiCost,
} as const;
