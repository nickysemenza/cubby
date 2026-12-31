import type { RunRepairWrite } from "@cubby/schemas/browser-repair";
import type { RunShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Row } from "~/ui/surfaces/row";

type ProductFact = Extract<RunRepairWrite, { kind: "save_product_fact" }>;

const fieldLabels: Record<ProductFact["field"], string> = {
  brand: "Brand",
  category: "Category",
  model: "Model",
  size: "Size",
  color: "Color",
  identifier: "Identifier",
};

function ProductFactRow({
  write,
  refresh,
  stale,
}: {
  write: ProductFact;
  refresh: () => Promise<void>;
  stale: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const undo = useMutation(
    run.undoRepairWrite.mutationOptions({
      onSettled: async () => {
        await refresh();
        setConfirming(false);
      },
    }),
  );
  const field = fieldLabels[write.field];
  const action = `Undo ${field.toLowerCase()}`;
  const host = URL.parse(write.sourceUrl)?.hostname.replace(/^www\./u, "");

  return (
    <RecordRow
      leading={
        <RecordDot
          state={write.undone ? "skipped" : "done"}
          label={write.undone ? "Undone" : "Saved"}
          spoken={!write.undone}
        />
      }
      primary={
        <Row gap="xs" align="center" wrap>
          <span className="break-words">
            {field} “{write.value}” on
          </span>
          <EntityRefLink entity="product" id={write.productShortcode} />
          {write.undone ? (
            <Badge variant="secondary" size="xs">
              Undone
            </Badge>
          ) : null}
        </Row>
      }
      secondary={host ? `Source: ${host}` : undefined}
      detail={
        undo.error ? (
          <ActionFailureNotice
            title="Couldn't undo this change"
            error={undo.error}
          />
        ) : undefined
      }
      actions={
        write.undone ? undefined : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={action}
              disabled={stale || undo.isPending || undo.isSuccess}
              onClick={() => setConfirming(true)}
            >
              Undo
            </Button>
            <ConfirmDialog
              open={confirming}
              onOpenChange={(open) => {
                if (!undo.isPending) setConfirming(open);
              }}
              title={`${action}?`}
              description="Remove this saved value from the Product. Automatic research will leave this field alone."
              action={action}
              pending={undo.isPending}
              pendingAction="Undoing…"
              irreversible={false}
              onConfirm={() =>
                undo.mutate({
                  productShortcode: write.productShortcode,
                  receiptRef: write.receiptRef,
                })
              }
            />
          </>
        )
      }
    />
  );
}

/** Both research paths publish their receipts in the member's work snapshot. */
export function ProductResearchRunChanges({ runId }: { runId: RunShortcode }) {
  const client = useQueryClient();
  const options = run.workSnapshot.queryOptions({ runId });
  const receiptTags = exactRippleTags([["runWorkSnapshot", runId]]);
  const snapshot = useQuery({
    ...options,
    meta: { ...options.meta, cacheTags: receiptTags, silentErrors: true },
  });
  const writes = snapshot.data?.repairWrites?.filter(
    (write) => write.kind === "save_product_fact",
  );
  if (!writes?.length) return null;

  const refresh = () => invalidateOperationTags(client, receiptTags);
  return (
    <section aria-label="Product research" className="grid min-w-0 gap-2">
      <h3 className="text-sm font-semibold text-foreground-strong">
        Product research
      </h3>
      {snapshot.isError ? (
        <InlineLoadFailure
          error={snapshot.error}
          title="Product research receipts"
          onRetry={() => void refresh()}
        />
      ) : null}
      <RecordList aria-label="Saved Product facts">
        {writes.map((write) => (
          <ProductFactRow
            key={write.receiptRef}
            write={write}
            refresh={refresh}
            stale={snapshot.isError}
          />
        ))}
      </RecordList>
    </section>
  );
}
