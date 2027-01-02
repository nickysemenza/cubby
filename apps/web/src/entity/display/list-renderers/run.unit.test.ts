import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { serverTreeBatchId } from "~/entity/hooks/use-server-tree-children";
import { createCubbyColumnHelper } from "~/ui/data-ink/table/table-features";

import type { ListRowOf } from "../list-renderer-types";

it("reads AI cost on a projected Run via FieldDisplay.cell and leaves folded batch rows blank", () => {
  type RunRow = ListRowOf<"run">;
  const columns = createEntityDisplayColumns(
    createEditorTestQueryClient(["run"]),
    "run",
    createCubbyColumnHelper<RunRow>(),
    undefined,
    { only: ["chargedCost"] },
  );
  const projected = fromPartial<RunRow>({ fields: {} });
  // The tree attaches this synthetic shape through the Run row type.
  const batch = {
    id: serverTreeBatchId({ parentId: null, value: "product_enrichment" }),
    childCount: 3,
  } as unknown as RunRow;
  const priced = fromPartial<RunRow>({
    fields: {
      chargedCostLabel: fieldValueFixture(
        entityFieldEnvelopeSchemas.run.list.shape.fields.shape.chargedCostLabel,
        "$0.02",
      ),
    },
  });
  let checked = 0;
  columns.visit((column) => {
    if (!("accessorFn" in column) || !column.accessorFn) return;
    checked += 1;
    expect(column.accessorFn(priced, 0)).toBe("$0.02");
    expect(column.accessorFn(batch, 1)).toBeNull();
    expect(column.accessorFn(projected, 2)).toBeNull();
  });
  expect(checked).toBe(1);
});
