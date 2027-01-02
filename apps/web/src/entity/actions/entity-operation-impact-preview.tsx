import type { EntityConnectionGroup } from "@cubby/schemas/entity-connections";
import {
  MERGE_IMPACT_LABELS,
  type OperationEffect,
} from "@cubby/schemas/entity-integrity";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import type { ReactNode } from "react";

import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

/**
 * Short verb phrase for a disposition's `effect`, from the delete/merge
 * survivor's point of view. `operation` only changes the `block` phrasing —
 * every other effect reads the same regardless of which operation triggered it.
 */
function dispositionPhrase(
  effect: OperationEffect,
  operation: "delete" | "merge",
): string {
  return effect === "block" && operation === "delete"
    ? "Blocks the delete"
    : MERGE_IMPACT_LABELS[effect];
}

/** Test-injectable seam for the `connections` query; defaults to production. */
export type ImpactPreviewOperations = {
  connections?: typeof entityGraph.connections;
};

/**
 * Incoming-connection impact for one entity, given the requested operation's
 * declared dispositions. Advisory only — the caller must never disable or
 * change its confirm action based on this preview; the mutation's structured
 * refusal (a `block` disposition surfacing as an error) stays the authority.
 */
function useConnectionImpact(
  id: string,
  operation: "delete" | "merge",
  operations?: ImpactPreviewOperations,
) {
  const connectionsOp = operations?.connections ?? entityGraph.connections;
  return useQuery(
    connectionsOp.queryOptions({ id, operation, limitPerGroup: 5 }),
  );
}

/** One entity's incoming groups with a disposition phrase, or its load state. */
function ImpactRow({
  id,
  operation,
  heading,
  operations,
}: {
  id: string;
  operation: "delete" | "merge";
  heading?: ReactNode;
  operations?: ImpactPreviewOperations;
}) {
  const query = useConnectionImpact(id, operation, operations);
  if (query.isPending) return <LoadingLine label="Checking connections…" />;
  if (query.isError)
    return <QueryError query={query} title="connection impact" />;
  const incoming = query.data.groups.filter(
    (group) => group.direction === "incoming" && group.count > 0,
  );
  if (incoming.length === 0) return null;
  return (
    <Stack gap="xs" className="min-w-0">
      {heading}
      <ConnectionImpactGroups groups={incoming} operation={operation} />
    </Stack>
  );
}

function ConnectionImpactGroups({
  groups,
  operation,
}: {
  groups: readonly EntityConnectionGroup[];
  operation: "delete" | "merge";
}) {
  return (
    <ul className="min-w-0 space-y-1 text-xs">
      {groups.map((group) => {
        const blocking = group.disposition?.effect === "block";
        return (
          <li
            key={group.edgeKey}
            className={cn("min-w-0", blocking && "text-destructive")}
          >
            {blocking ? (
              <WarningIcon
                aria-hidden="true"
                className="mr-1 inline size-3 shrink-0 align-[-0.125em]"
              />
            ) : null}
            <span className="font-medium">{group.label}</span> ({group.count}) —{" "}
            <span>
              {group.disposition
                ? dispositionPhrase(group.disposition.effect, operation)
                : "No impact recorded"}
            </span>
            {group.disposition?.description && (
              <span className="block text-muted-foreground">
                {group.disposition.description}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Rows beyond this get no per-row query: one `connections` call each adds up. */
const MAX_PREVIEWED_DELETE_TARGETS = 5;

function ImpactPreviewList({
  operation,
  targets,
  operations,
  maxTargets,
  showRowHeadings = true,
}: {
  operation: "delete" | "merge";
  targets: readonly { id: string; label: ReactNode }[];
  operations?: ImpactPreviewOperations;
  maxTargets?: number;
  showRowHeadings?: boolean;
}) {
  if (targets.length === 0) return null;
  const shown =
    maxTargets === undefined ? targets : targets.slice(0, maxTargets);
  const hidden = targets.length - shown.length;
  return (
    <Stack gap="sm" className="min-w-0 border-t border-border pt-2">
      {showRowHeadings && (
        <p className="text-xs font-medium text-muted-foreground">
          Connections affected
        </p>
      )}
      {shown.map((target) => (
        <ImpactRow
          key={target.id}
          id={target.id}
          operation={operation}
          operations={operations}
          heading={
            showRowHeadings ? (
              <p className="min-w-0 text-xs font-medium wrap-anywhere">
                {target.label}
              </p>
            ) : (
              <p className="text-xs font-medium text-muted-foreground">
                Connections affected
              </p>
            )
          }
        />
      ))}
      {hidden > 0 && (
        <p className="text-xs text-muted-foreground">
          Connections for {hidden} more selected rows are not previewed.
        </p>
      )}
      <Description size="xs">
        This preview is advisory; the {operation} re-checks before it runs.
      </Description>
    </Stack>
  );
}

/**
 * Delete impact for one or several rows in one block. A single row omits the
 * per-row name heading; a selection lists each row's name over its own
 * incoming connections, capped so a large selection does not fan out queries.
 */
export function DeleteImpactPreviewList({
  targets,
  operations,
}: {
  targets: readonly { id: string; label: ReactNode }[];
  operations?: ImpactPreviewOperations;
}) {
  return (
    <ImpactPreviewList
      operation="delete"
      targets={targets}
      operations={operations}
      maxTargets={MAX_PREVIEWED_DELETE_TARGETS}
      showRowHeadings={targets.length > 1}
    />
  );
}

/** Impact preview for several merge losers at once, with one shared note. */
export function MergeImpactPreview({
  losers,
  operations,
}: {
  losers: readonly { id: string; label: ReactNode }[];
  operations?: ImpactPreviewOperations;
}) {
  return (
    <ImpactPreviewList
      operation="merge"
      targets={losers}
      operations={operations}
    />
  );
}
