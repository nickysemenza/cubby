import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Badge } from "~/ui/primitives/badge";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

const childRunRow = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  status: z.string().nullish(),
  displayStatus: z.string().nullish(),
  outcomeLine: z.string().nullish(),
  stateReason: z.string().nullish(),
  wallTime: z.string().nullish(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

function readEnvelopeString(
  row: z.infer<typeof childRunRow>,
  key:
    | "displayName"
    | "displayStatus"
    | "outcomeLine"
    | "stateReason"
    | "wallTime",
): string | null {
  const direct = row[key];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const envelope = row.fields?.[key];
  if (envelope && typeof envelope === "object") {
    const val: unknown = fieldValueOf(envelope as never);
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

const STATUS_LABELS: Record<string, string> = {
  running: "Running",
  paused: "Paused",
  paused_auth: "Needs authorization",
  paused_offline: "Paused",
  waiting_for_funding: "Waiting for funding",
  needs_review: "Needs review",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  dispatch_failed: "Dispatch failed",
  retried: "Retried",
};

function dotStateOf(
  status: string | null | undefined,
): "done" | "running" | "warning" | "failed" | "not_reached" {
  switch (status) {
    case "completed":
      return "done";
    case "running":
      return "running";
    case "paused":
    case "paused_auth":
    case "needs_review":
    case "waiting_for_funding":
      return "warning";
    case "failed":
    case "dispatch_failed":
      return "failed";
    default:
      return "not_reached";
  }
}

function badgeVariantOf(
  status: string | null | undefined,
): "positive" | "info" | "warning" | "destructive" | "secondary" {
  switch (status) {
    case "completed":
      return "positive";
    case "running":
      return "info";
    case "paused":
    case "paused_auth":
    case "needs_review":
    case "waiting_for_funding":
      return "warning";
    case "failed":
    case "dispatch_failed":
      return "destructive";
    default:
      return "secondary";
  }
}

function statusLabelOf(status: string | null | undefined): string {
  if (!status) return "Unknown";
  return STATUS_LABELS[status] ?? status.replaceAll("_", " ");
}

/** Compact Child runs list: name, state badge, and progress/outcome line. */
export const RunChildrenSection: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => {
  const limit = place?.rows ?? 25;
  const query = useQuery(
    entityList.list.queryOptions({
      entity: "run",
      filters: { parentRunId: [record.id] },
      pagination: { pageIndex: 0, pageSize: limit },
    }),
  );

  if (query.isPending) return <LoadingLine label="Loading child runs…" />;
  if (query.isError) return <QueryError query={query} title="child runs" />;

  const items = query.data.items
    .map((item) => childRunRow.safeParse(item))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));

  if (items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No child runs were started by this run.
      </p>
    );
  }

  return (
    <RecordList aria-label={`Child runs (${countLabel(items.length, "run")})`}>
      {items.map((child) => {
        const name = readEnvelopeString(child, "displayName");
        const state =
          readEnvelopeString(child, "displayStatus") ?? child.status;
        const outcome = readEnvelopeString(child, "outcomeLine");
        const reason = readEnvelopeString(child, "stateReason");
        const wall = readEnvelopeString(child, "wallTime");
        const progress = [outcome, reason]
          .filter((part): part is string => Boolean(part))
          .join(" · ");
        return (
          <RecordRow
            key={child.id}
            leading={
              <RecordDot
                state={dotStateOf(state)}
                label={statusLabelOf(state)}
              />
            }
            primary={
              <RecordPillHost host="mixed">
                <EntityRefLink
                  entity="run"
                  id={child.id}
                  name={name ?? undefined}
                />
              </RecordPillHost>
            }
            secondary={progress || wall || undefined}
            trailing={
              <Badge variant={badgeVariantOf(state)} size="xs">
                {statusLabelOf(state)}
              </Badge>
            }
          />
        );
      })}
    </RecordList>
  );
};
