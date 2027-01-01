import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { QueryClient } from "@tanstack/react-query";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { serverTreeBatchId } from "~/entity/hooks/use-server-tree-children";
import { createCubbyColumnHelper } from "~/ui/data-ink/table/table-features";

import type { ListRowOf } from "../list-renderer-types";
import { runListRenderers } from "./run";

it("reads AI cost on a projected Run and leaves folded batch rows blank", () => {
  type RunRow = ListRowOf<"run">;
  const columns = runListRenderers["run-ai-cost"](
    createCubbyColumnHelper<RunRow>(),
    new QueryClient(),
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
  columns.visit(({ accessorFn }) => {
    expect(accessorFn?.(priced, 0)).toBe("$0.02");
    expect(accessorFn?.(batch, 1)).toBeNull();
    expect(accessorFn?.(projected, 2)).toBeNull();
  });
});
