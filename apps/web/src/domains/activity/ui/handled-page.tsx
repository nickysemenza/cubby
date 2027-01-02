import { auditEntitySchema, auditLogActionSchema } from "@cubby/schemas/audit";
import type { Entity } from "@cubby/schemas/entity";
import {
  WAYFINDING_DOMAINS,
  WAYFINDING_DOMAIN_PRESENTATION,
  type WayfindingDomain,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { OrderScope } from "@cubby/schemas/values/filter";
import type { ColumnFiltersState } from "@tanstack/react-table";
import { useMemo, useState } from "react";

import {
  useHouseholdPulse,
  useMarkActivitySeen,
} from "~/domains/home/ui/household-pulse";
import { useActivityFilter } from "~/entity/audit-log/activity-filter";
import {
  type ActivityFilter,
  AuditLogList,
  type AuditLogSession,
} from "~/entity/audit-log/audit-log-list";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import { EntityIcon } from "~/entity/entities";
import { Page } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import {
  SweepStatusLine,
  useRunningSweep,
} from "~/entity/suggestions/sweep-status";
import { formatInstant } from "~/lib/date-format";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  type Filter,
  type FilterBarField,
  filterStateToBarFilters,
} from "~/ui/data-ink/table/filter-bar-core";
import { DomainDot } from "~/ui/domain/icon-tile";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option-types";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Button } from "~/ui/primitives/button";
import {
  domainForEntity,
  domainWayfinding,
} from "~/ui/surfaces/domain-wayfinding";
import { Stack } from "~/ui/surfaces/stack";

import {
  type HandledSearch,
  parseRecordParam,
  wayfindingDomain,
} from "./handled-search";

const kindsOn = (domain: WayfindingDomain | undefined) =>
  auditEntitySchema.options.filter(
    (kind) => !domain || entityRoster[kind].domain === domain,
  );

const DOMAIN_OPTIONS = WAYFINDING_DOMAINS.filter(
  (domain) => kindsOn(domain).length > 0,
).map((domain) => ({
  value: domain,
  label: WAYFINDING_DOMAIN_PRESENTATION[domain].label,
}));

const WHO_OPTIONS = [
  { value: "all", label: "All writers" },
  { value: "cubby", label: "Cubby" },
];

const ACTION_OPTIONS = [
  { value: "create", label: "Created" },
  { value: "update", label: "Updated" },
  { value: "delete", label: "Deleted" },
];

const WRITER_OPTIONS = [
  { value: "people", label: "People" },
  { value: "agents", label: "Agents" },
];

const EMPTY_WRITERS: ActivityFilter["writers"] = new Set();

const ACTION_FIELD: FilterBarField = {
  key: "action",
  label: "Action",
  type: "multiselect",
  valueType: "enum",
  options: ACTION_OPTIONS,
};

const WRITER_FIELD: FilterBarField = {
  key: "writer",
  label: "Writer",
  type: "multiselect",
  valueType: "enum",
  options: WRITER_OPTIONS,
};

const DOMAIN_FIELD: FilterBarField = {
  key: "domain",
  label: "Domain",
  type: "select",
  valueType: "enum",
  options: DOMAIN_OPTIONS,
};

/** Domain-grouped `shelf: "index"` options for a list of entity kinds. */
export function domainEntityFilterOptions(
  entities: readonly Entity[],
): PickerOption[] {
  return entities.map((entity) => {
    const domain = domainForEntity(entity);
    return {
      value: entity,
      label: entityRoster[entity].plural,
      icon: (
        <EntityIcon entity={entity} className="size-3.5 shrink-0" aria-hidden />
      ),
      group: domain
        ? {
            id: domain,
            label: domainWayfinding(domain).label,
            order: WAYFINDING_DOMAINS.indexOf(domain),
          }
        : {
            id: "other",
            label: "Records & system",
            order: WAYFINDING_DOMAINS.length,
          },
      groupLeading: domain ? (
        <DomainDot domain={domain} className="size-1.5" />
      ) : undefined,
    };
  });
}

/** One receipts log by household day: what people, agents and Cubby changed. */
export function HandledPage({
  search,
  onSearch,
  session,
}: {
  search: HandledSearch;
  onSearch: (patch: Partial<HandledSearch>, replace?: boolean) => void;
  /** Auth state override for browser tests. */
  session?: AuditLogSession;
}) {
  const [finding, setFinding] = useState(false);
  const [activityFilter, setActivityFilter] = useActivityFilter();
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  const cubbyOnly = search.status === "automatic";
  const record = parseRecordParam(search.record);
  const recordCode = record?.code;
  const orders: OrderScope = search.orders ?? "mine";
  const scopedOrders = recordCode ? undefined : orders;
  const kinds = useMemo(() => kindsOn(search.domain), [search.domain]);
  const domainKinds = search.domain ? kinds : undefined;
  const cubbyFilter = useMemo<ActivityFilter>(
    () => ({ actions: activityFilter.actions, writers: EMPTY_WRITERS }),
    [activityFilter.actions],
  );
  const filterFields = useMemo<FilterBarField[]>(() => {
    if (cubbyOnly) return [ACTION_FIELD];
    return [
      DOMAIN_FIELD,
      {
        key: "entityKind",
        label: "Record kind",
        type: "select",
        valueType: "enum",
        shelf: "index",
        omnibarScopeLabel: "Kind",
        shelfLabel: "Record kinds",
        allOption: { label: "All records" },
        options: domainEntityFilterOptions(kinds),
      },
      ACTION_FIELD,
      WRITER_FIELD,
    ];
  }, [cubbyOnly, kinds]);
  const barFilters = useMemo(() => {
    const columnFilters: ColumnFiltersState = [];
    if (!cubbyOnly && search.domain) {
      columnFilters.push({ id: "domain", value: search.domain });
    }
    if (!cubbyOnly && search.entityKind) {
      columnFilters.push({ id: "entityKind", value: search.entityKind });
    }
    if (activityFilter.actions.size > 0) {
      columnFilters.push({
        id: "action",
        value: [...activityFilter.actions],
      });
    }
    if (!cubbyOnly && activityFilter.writers.size > 0) {
      columnFilters.push({
        id: "writer",
        value: [...activityFilter.writers],
      });
    }
    return filterStateToBarFilters(columnFilters, filterFields);
  }, [
    activityFilter.actions,
    activityFilter.writers,
    cubbyOnly,
    filterFields,
    search.domain,
    search.entityKind,
  ]);
  const handleFiltersChange = (nextFilters: Filter[]) => {
    const byField = new Map(
      nextFilters.map((filter) => [filter.field, filter]),
    );
    const nextActions = new Set(
      (byField.get("action")?.values ?? []).flatMap((value) => {
        const parsed = auditLogActionSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      }),
    );
    if (cubbyOnly) {
      setActivityFilter((previous) => ({ ...previous, actions: nextActions }));
      return;
    }
    const nextDomain = wayfindingDomain.safeParse(
      byField.get("domain")?.values[0],
    ).data;
    const domainChanged = nextDomain !== search.domain;
    const nextEntityKind = domainChanged
      ? undefined
      : auditEntitySchema.safeParse(byField.get("entityKind")?.values[0]).data;
    if (domainChanged || nextEntityKind !== search.entityKind) {
      onSearch({ domain: nextDomain, entityKind: nextEntityKind }, true);
    }
    const nextWriters = new Set(
      (byField.get("writer")?.values ?? []).filter(
        (value): value is "people" | "agents" =>
          value === "people" || value === "agents",
      ),
    );
    setActivityFilter({ actions: nextActions, writers: nextWriters });
  };
  const pulse = useHouseholdPulse();
  const fresh =
    pulse.data?.data?.handledDigest.items.reduce(
      (sum, item) => sum + item.sinceLastSeenCount,
      0,
    ) ?? 0;
  const markCaughtUp = useMarkActivitySeen({
    onSuccess: () => {
      if (search.since) onSearch({ since: undefined }, true);
    },
  });
  return (
    <Page
      variant="list"
      title="Changes"
      layout="full"
      bodyGutter="standard"
      actions={
        <>
          {fresh > 0 || search.since ? (
            <Button
              variant="outline"
              disabled={markCaughtUp.isPending}
              onClick={() => markCaughtUp.mutate()}
            >
              {markCaughtUp.isPending ? "Marking…" : "Mark caught up"}
            </Button>
          ) : null}
          {/* Opens the "Find suggestions" dialog, whose own button starts the
              Sweep. No ellipsis: in Cubby a trailing "…" marks work in progress. */}
          <Button variant="outline" onClick={() => setFinding(true)}>
            Find suggestions
          </Button>
        </>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        onStarted={(runId) => onSearch({ sweep: runId, status: undefined })}
      />
      <Stack gap="sm">
        {sweep ? <SweepStatusLine key={sweep} runId={sweep} /> : null}
        {record ? (
          <RecordChip
            entity={record.entity}
            code={record.code}
            onClear={() => onSearch({ record: undefined })}
          />
        ) : null}
        {search.since ? (
          <SinceChip
            since={search.since}
            onClear={() => onSearch({ since: undefined }, true)}
          />
        ) : null}
        <FilterBar
          fields={filterFields}
          filters={barFilters}
          onChange={handleFiltersChange}
          defaultShelfOpen={false}
          leadingSlot={
            <>
              {recordCode ? null : (
                <OrderScopePicker
                  value={orders}
                  onValueChange={(next) =>
                    onSearch(
                      { orders: next === "mine" ? undefined : next },
                      true,
                    )
                  }
                />
              )}
              <Picker
                mode="segmented"
                label="Changed by"
                compact
                options={WHO_OPTIONS}
                value={cubbyOnly ? "cubby" : "all"}
                onValueChange={(value) =>
                  onSearch(
                    value === "cubby"
                      ? { status: "automatic" }
                      : { status: undefined },
                    true,
                  )
                }
              />
            </>
          }
        />
        {cubbyOnly ? (
          <AuditLogList
            cubbyChanges
            channel="system"
            orders={scopedOrders}
            createdAtFrom={search.since}
            showEntityLink
            entityId={recordCode}
            filter={cubbyFilter}
            hideFilterChips
            session={session}
          />
        ) : (
          <AuditLogList
            key={`${search.domain ?? ""}:${search.entityKind ?? ""}`}
            showEntityLink
            entityKind={search.entityKind}
            entityKinds={search.entityKind ? undefined : domainKinds}
            entityId={recordCode}
            orders={scopedOrders}
            createdAtFrom={search.since}
            filter={activityFilter}
            onFilterChange={setActivityFilter}
            hideFilterChips
            session={session}
          />
        )}
      </Stack>
    </Page>
  );
}

/** The record the log is scoped to, removable. */
function RecordChip({
  entity,
  code,
  onClear,
}: {
  entity: NonNullable<ReturnType<typeof parseRecordParam>>["entity"];
  code: string;
  onClear: () => void;
}) {
  return (
    <span className="inline-flex w-fit items-center gap-1 rounded-chip border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">Record</span>
      <EntityRefLink entity={entity} id={code} />
      <RemoveButton
        type="button"
        aria-label="Clear record scope"
        onClick={onClear}
        className="rounded-chip text-muted-foreground"
      />
    </span>
  );
}

/** Today's "View all" names where its receipts count from. */
function SinceChip({ since, onClear }: { since: string; onClear: () => void }) {
  return (
    <span className="inline-flex w-fit items-center gap-1 rounded-chip border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">Since</span>
      <time
        dateTime={since}
        title={formatInstant(since, "timestampExact")}
        className="font-mono tabular-nums"
      >
        {formatInstant(since, "monthDayTime")}
      </time>
      <RemoveButton
        type="button"
        aria-label="Clear since filter"
        onClick={onClear}
        className="rounded-chip text-muted-foreground"
      />
    </span>
  );
}
