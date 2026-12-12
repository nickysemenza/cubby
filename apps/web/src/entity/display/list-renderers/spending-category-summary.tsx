import { spendingCategorySummarySchema } from "@cubby/schemas/spending-classification";

import { readRecordField } from "~/entity/entity-references";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { NoneValue } from "~/ui/primitives/none-value";

import { SpendingCategorySummaryValue } from "../detail-field-renderers/spending-category-summary";

export const categorySummaryListRenderer = <TRow extends object>(
  helper: CubbyColumnHelper<TRow>,
): CubbyColumnCollection<TRow> =>
  createCubbyColumnCollection<TRow>((add) => {
    add(
      helper.accessor(
        (row) =>
          readRecordField(
            row,
            "spendingCategorySummary",
            spendingCategorySummarySchema.nullish(),
          ),
        {
          id: "spendingCategorySummary",
          header: "Expense categories",
          enableSorting: false,
          meta: { className: "w-40" },
          cell: (info) => {
            const summary = readRecordField(
              info.row.original,
              "spendingCategorySummary",
              spendingCategorySummarySchema.nullish(),
            );
            return summary ? (
              <SpendingCategorySummaryValue summary={summary} compact />
            ) : (
              <NoneValue />
            );
          },
        },
      ),
    );
  });
