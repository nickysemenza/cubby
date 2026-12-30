import type { Entity } from "@cubby/schemas/entity";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useState } from "react";

import { verbDef } from "~/entity/actions/action-verbs";
import { useEntityRowQuickAction } from "~/entity/actions/entity-action-runtime";
import { readRecordState } from "~/entity/display/list-renderers/generic-state";
import { usePageSectionReporter } from "~/entity/entity-detail/page/page-loads-context";
import { useRowActive } from "~/ui/data-ink/table/row-activity";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";

/**
 * The row's quick command beside its menu: the first declared
 * `list.quickActions` verb the row offers. A row that needs the member shows
 * it always; other rows mount it only while the row is active (hovered,
 * focused, inspected, or on a touch screen). A table inside a record's
 * section draws none: the record's own sections and header carry its
 * commands, and the verb stays in the row menu.
 */
export function RowQuickAction<TRow extends { id: string | number }>({
  entity,
  row,
}: {
  entity: Entity;
  row: TRow;
}) {
  const queryClient = useQueryClient();
  const quick = useEntityRowQuickAction(entity, row);
  const inRecord = usePageSectionReporter() !== null;
  const rowActive = useRowActive();
  const [pending, setPending] = useState(false);
  if (!quick || inRecord) return null;
  const state = readRecordState(queryClient, entity, row);
  const needs = state?.phase === "needs" || state?.stalled === true;
  // A running command keeps its button while the pointer moves away.
  if (!needs && !rowActive && !pending) return null;
  const { label, icon: Icon } = verbDef(quick.verb);
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={pending}
      aria-label={`${label} · ${
        "name" in row && typeof row.name === "string"
          ? `${row.name}, ${row.id}`
          : String(row.id)
      }`}
      className={cn(
        "table-row-surface shadow-[-10px_0_10px_-2px_var(--table-record-surface,var(--table-row-surface))]",
        !needs &&
          "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
      )}
      onClick={async (event) => {
        event.stopPropagation();
        setPending(true);
        try {
          await quick.run();
        } catch (error) {
          showErrorToast(error);
        } finally {
          setPending(false);
        }
      }}
    >
      <Icon aria-hidden data-icon="inline-start" />
      {label}
    </Button>
  );
}
