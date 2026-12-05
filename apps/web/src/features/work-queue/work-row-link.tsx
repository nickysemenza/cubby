import { entityRoster } from "@cubby/schemas/entity-roster";
import type { WorkQueueRow } from "@cubby/schemas/work-queue";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { EntityPill } from "~/entity/components/entity-pill";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entities, isBrowserRoutedEntity } from "~/entity/entities";

type WorkRowSource = Pick<
  WorkQueueRow,
  "entity" | "id" | "name" | "link" | "reasonKeys"
>;

/** A Suggestion row's review search: every kind, scoped to its record. */
export function suggestionsSearch(row: WorkRowSource) {
  if (row.link.kind !== "suggestions") return null;
  return row.entity && row.id ? { record: `${row.entity}:${row.id}` } : {};
}

/** A diagnostic row's queue search: its own reason group. */
function reasonSearch(row: WorkRowSource) {
  const reason = row.reasonKeys[0];
  return row.link.kind === "reason" && reason ? { reason } : null;
}

/** Where a row's Open goes: the scoped Suggestions page, its reason group, or its record. */
export function workRowHref(row: WorkRowSource) {
  const suggestions = suggestionsSearch(row);
  if (suggestions)
    return suggestions.record
      ? `/work/handled?${new URLSearchParams({ record: suggestions.record }).toString()}`
      : "/work/handled";
  const reason = reasonSearch(row);
  if (reason)
    return `/system/pipelines?${new URLSearchParams({ pane: "queue", ...reason }).toString()}`;
  if (row.entity === null || row.id === null) return undefined;
  return isBrowserRoutedEntity(row.entity)
    ? `/${entities[row.entity].basePath}/${row.id}`
    : undefined;
}

/** The record's singular label; a diagnostic count has none. */
export function workRowType(row: Pick<WorkQueueRow, "entity">) {
  return row.entity ? entityRoster[row.entity].singular : null;
}

const LINK_CLASS =
  "truncate font-medium text-foreground underline-offset-2 outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring";

/** The row's name as a link to wherever its work happens. */
export function WorkRowLink({
  row,
  className,
}: {
  row: WorkRowSource;
  className?: string;
}) {
  const suggestions = suggestionsSearch(row);
  if (suggestions)
    return (
      <Link
        to="/work/handled"
        search={suggestions}
        title={row.name}
        className={cn(LINK_CLASS, className)}
      >
        {row.entity && row.id ? (
          <EntityPill
            entity={row.entity}
            id={row.id}
            name={row.name}
            displayImage={null}
          />
        ) : (
          row.name
        )}
      </Link>
    );
  const reason = reasonSearch(row);
  if (reason)
    return (
      <Link
        to="/system/pipelines"
        search={{ pane: "queue", ...reason }}
        title={row.name}
        className={cn(LINK_CLASS, className)}
      >
        {row.name}
      </Link>
    );
  return row.entity && row.id && isBrowserRoutedEntity(row.entity) ? (
    <EntityRefLink
      entity={row.entity}
      id={row.id}
      name={row.name}
      className={cn("max-w-full min-w-0", className)}
    />
  ) : (
    <span className={cn("truncate font-medium", className)}>{row.name}</span>
  );
}
