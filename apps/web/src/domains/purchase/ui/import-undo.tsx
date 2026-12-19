import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { entityDetailLink } from "~/entity/entities";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function ImportUndo({ id }: { id: string }) {
  const purchaseId = parseShortcodeFor("purchase", id);
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const previewOptions = run.importUndoPreview.queryOptions({ purchaseId });
  const preview = useQuery({
    ...previewOptions,
    // Keep cached across remounts, but tag with run/purchase/expense so import,
    // undo, and purchase edits invalidate immediately.
    meta: {
      ...previewOptions.meta,
      cacheTags: [
        ...(previewOptions.meta?.cacheTags ?? []),
        ["run"],
        ["purchase"],
        ["expense"],
      ],
    },
  });
  const undo = useMutation(run.undoPrepared.mutationOptions());
  if (undo.isError)
    return (
      <p role="alert">
        Couldn’t confirm the undo. Refresh the purchase to review its current
        records.
      </p>
    );
  const receipt = preview.data;
  if (!receipt || undo.isSuccess) return null;
  if (!confirm)
    return (
      <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
        Undo receipt import
      </Button>
    );
  const { lineCount, totalMinor, runId, operationId } = receipt;
  return (
    <Stack gap="sm">
      <p className="text-sm">
        Remove this purchase and {lineCount}{" "}
        {lineCount === 1 ? "expense" : "expenses"} from spending (
        {formatCurrency(Number(totalMinor) / 100, 2, { fixedCents: true })})?
        Cubby keeps the original evidence and skips this purchase on replay.
      </p>
      <Row>
        <Button
          size="sm"
          disabled={undo.isPending}
          onClick={() =>
            undo.mutate(
              { purchaseId, operationId, runId },
              {
                onSuccess: () => void navigate(entityDetailLink("run", runId)),
              },
            )
          }
        >
          Remove purchase
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={undo.isPending}
          onClick={() => setConfirm(false)}
        >
          Keep purchase
        </Button>
      </Row>
    </Stack>
  );
}
