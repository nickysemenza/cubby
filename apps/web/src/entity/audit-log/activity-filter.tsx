import { auditLogActionSchema } from "@cubby/schemas/audit";
import { auditChannelSchema, type AuditChannel } from "@cubby/schemas/context";
import { useState } from "react";
import type { z } from "zod";

import { Row } from "~/ui/layout/row";
import { FilterChipGroup } from "~/ui/records/filter-chips";

type AuditAction = z.infer<typeof auditLogActionSchema>;
type ActivityWriter = "people" | "agents";

/**
 * Who made a write, read from how it entered the app: a member's own client, or
 * an MCP agent and Cubby's unattended work.
 */
const WRITER_BY_CHANNEL = {
  web: "people",
  api: "people",
  caldav: "people",
  mcp: "agents",
  system: "agents",
} as const satisfies Record<AuditChannel, ActivityWriter>;

const WRITERS: readonly ActivityWriter[] = ["people", "agents"];
const ACTION_LABELS = {
  create: "Created",
  update: "Updated",
  delete: "Deleted",
} as const satisfies Record<AuditAction, string>;
const WRITER_LABELS = {
  people: "People",
  agents: "Agents",
} as const satisfies Record<ActivityWriter, string>;

export type ActivityFilter = {
  actions: ReadonlySet<AuditAction>;
  writers: ReadonlySet<ActivityWriter>;
};

const NO_FILTER: ActivityFilter = { actions: new Set(), writers: new Set() };

export const isActivityFiltered = (filter: ActivityFilter) =>
  filter.actions.size > 0 || filter.writers.size > 0;

/**
 * The audit read's `action` and `channel` inputs for the pressed chips, so the
 * server narrows every page; none pressed in a group sends nothing for it.
 */
export function activityFilterQuery(filter: ActivityFilter) {
  const channels = auditChannelSchema.options.filter((channel) =>
    filter.writers.has(WRITER_BY_CHANNEL[channel]),
  );
  return {
    action: filter.actions.size ? [...filter.actions] : undefined,
    channel: channels.length ? channels : undefined,
  };
}

/** Chip state for one timeline; it is not kept in the URL. */
export function useActivityFilter() {
  return useState(NO_FILTER);
}

const toggled = <Value,>(values: ReadonlySet<Value>, value: Value) => {
  const next = new Set(values);
  if (!next.delete(value)) next.add(value);
  return next;
};

export function ActivityFilterChips({
  filter,
  onChange,
  writers = true,
}: {
  filter: ActivityFilter;
  onChange: (filter: ActivityFilter) => void;
  /** False where the read already selects one channel. */
  writers?: boolean;
}) {
  return (
    <Row wrap gap="md">
      <FilterChipGroup
        label="Action"
        options={auditLogActionSchema.options}
        selected={filter.actions}
        formatLabel={(action) => ACTION_LABELS[action]}
        onToggle={(action) =>
          onChange({ ...filter, actions: toggled(filter.actions, action) })
        }
      />
      {writers ? (
        <FilterChipGroup
          label="Writer"
          options={WRITERS}
          selected={filter.writers}
          formatLabel={(writer) => WRITER_LABELS[writer]}
          onToggle={(writer) =>
            onChange({ ...filter, writers: toggled(filter.writers, writer) })
          }
        />
      ) : null}
    </Row>
  );
}
