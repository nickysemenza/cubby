import { countLabel } from "@cubby/schemas/values/pluralize";
import type {
  WorkChecklistCheck,
  WorkChecklistGroup,
  WorkChecklistType,
} from "@cubby/schemas/work-checklists";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import { EntityIcon } from "~/entity/entity-identity";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { DomainDot } from "~/ui/domain/icon-tile";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";

type ChecklistDisplayRow =
  | { kind: "group"; group: WorkChecklistGroup }
  | { kind: "type"; item: WorkChecklistType };

function CountCell({ value }: { value: number | null }) {
  if (value === null) {
    return (
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        —
      </span>
    );
  }
  return (
    <span
      className={
        value === 0
          ? "font-mono text-xs text-muted-foreground tabular-nums"
          : "font-mono text-xs tabular-nums"
      }
    >
      {formatCount(value)}
    </span>
  );
}

function passingText(
  check: WorkChecklistCheck,
  countsIncomplete: boolean,
): string {
  if (countsIncomplete) return "Updating";
  if (check.passed === null || check.applicable === null) return "—";
  if (check.applicable === 0) return "None apply";
  return `${formatCount(check.passed)} of ${formatCount(check.applicable)}`;
}

function buildCheckDetailColumns(
  countsIncomplete: boolean,
): readonly StaticTableColumn<WorkChecklistCheck>[] {
  return [
    {
      id: "check",
      header: "Check",
      cellClassName:
        "h-auto px-3 py-2 font-medium whitespace-normal text-foreground-strong",
      headClassName: "px-3",
      cell: (check) => check.label,
    },
    {
      id: "countsAs",
      header: "Counts as",
      cellClassName: "h-auto px-3 py-2 text-muted-foreground",
      headClassName: "px-3",
      cell: (check) => check.countsAs,
    },
    {
      id: "failsWhen",
      header: "Fails when",
      cellClassName:
        "h-auto min-w-52 px-3 py-2 whitespace-normal text-foreground",
      headClassName: "px-3",
      cell: (check) => check.failsWhen,
    },
    {
      id: "passing",
      header: "Passing",
      numeric: true,
      cellClassName: "h-auto px-3 py-2",
      headClassName: "px-3",
      cell: (check) => passingText(check, countsIncomplete),
    },
  ];
}

function TypeChecklistDetail({ item }: { item: WorkChecklistType }) {
  const detailColumns = useMemo(
    () => buildCheckDetailColumns(item.countsIncomplete),
    [item.countsIncomplete],
  );
  const updatingMessage =
    item.countsIncomplete && item.available
      ? item.records != null &&
        item.evaluatedRecords != null &&
        item.evaluatedRecords > 0
        ? `Updating · ${formatCount(item.evaluatedRecords)} of ${formatCount(item.records)} checked on current rules.`
        : "Updating · Snapshots are catching up to current rules."
      : null;

  return (
    <div className="grid gap-2 py-2">
      {!item.available && item.error ? (
        <p className="inline-flex items-center gap-1.5 text-xs text-warning-ink">
          <WarningIcon aria-hidden className="size-3.5 shrink-0" />
          <span>{item.error}</span>
        </p>
      ) : updatingMessage ? (
        <p className="text-xs text-muted-foreground">{updatingMessage}</p>
      ) : null}
      <StaticTable
        rows={item.checks}
        rowKey={(check) => check.check}
        columns={detailColumns}
        containerClassName="rounded-well border border-hairline-soft bg-sheet"
      />
      <div className="flex flex-wrap items-center gap-4 text-xs">
        <Link
          to="/work"
          search={{ tab: "records", recordType: item.entity }}
          className="font-medium text-link hover:underline"
        >
          View {item.label.toLowerCase()} in All records
        </Link>
        {item.entity !== "usda-food" ? (
          <Link
            to="/system/quality"
            search={{ view: "rubric", entity: item.entity }}
            className="text-muted-foreground hover:text-foreground hover:underline"
          >
            Inspect rule conditions
          </Link>
        ) : null}
      </div>
    </div>
  );
}

const omitForGroup = (row: ChecklistDisplayRow) =>
  row.kind === "group" ? null : {};

function buildChecklistColumns(
  expanded: Readonly<Record<string, boolean>>,
  toggle: (entity: string) => void,
): readonly StaticTableColumn<ChecklistDisplayRow>[] {
  return [
    {
      id: "type",
      header: "Type",
      headClassName: "px-3",
      cellProps: (row) =>
        row.kind === "group"
          ? {
              colSpan: 8,
              className:
                "h-auto bg-well/50 px-3 pt-4 pb-1.5 text-xs font-semibold text-foreground-strong",
            }
          : { className: "px-3 py-1.5" },
      cell: (row) => {
        if (row.kind === "group") {
          return (
            <span className="inline-flex items-center gap-1.5">
              {row.group.domain ? (
                <DomainDot domain={row.group.domain} className="size-[6px]" />
              ) : null}
              <span>{row.group.label}</span>
            </span>
          );
        }
        const isOpen = Boolean(expanded[row.item.entity]);
        return (
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => toggle(row.item.entity)}
            className="flex min-h-8 w-full items-center gap-2 text-left text-sm font-medium text-foreground-strong outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {isOpen ? (
              <ChevronDownIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : (
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            )}
            <EntityIcon
              entity={row.item.entity}
              className="size-4 shrink-0"
              aria-hidden
            />
            <span>{row.item.label}</span>
          </button>
        );
      },
    },
    {
      id: "essential",
      header: "Essential",
      numeric: true,
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? (
          <CountCell value={row.item.counts.essential} />
        ) : null,
    },
    {
      id: "core",
      header: "Core",
      numeric: true,
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? <CountCell value={row.item.counts.core} /> : null,
    },
    {
      id: "polish",
      header: "Polish",
      numeric: true,
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? (
          <CountCell value={row.item.counts.polish} />
        ) : null,
    },
    {
      id: "problem",
      header: "Problem",
      numeric: true,
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? (
          <CountCell value={row.item.counts.problem} />
        ) : null,
    },
    {
      id: "score",
      header: "Score",
      headClassName: "px-3",
      cellClassName: "px-3 text-xs text-muted-foreground",
      cellProps: omitForGroup,
      cell: (row) => (row.kind === "type" ? row.item.scoreRule : null),
    },
    {
      id: "records",
      header: "Records",
      numeric: true,
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? <CountCell value={row.item.records} /> : null,
    },
    {
      id: "openRecords",
      header: "With something open",
      numeric: true,
      headClassName: "px-3",
      cellClassName: "px-3",
      cellProps: omitForGroup,
      cell: (row) =>
        row.kind === "type" ? (
          row.item.countsIncomplete ? (
            <span className="text-xs text-muted-foreground">Updating</span>
          ) : (
            <CountCell value={row.item.openRecords} />
          )
        ) : null,
    },
  ];
}

export function WorkChecklists() {
  const enabled = useHydrated();
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>(
    {},
  );
  const query = useQuery({
    ...workQueue.checklists.queryOptions({}),
    enabled,
  });

  const toggle = (entity: string) => {
    setExpanded((current) => ({ ...current, [entity]: !current[entity] }));
  };

  const rows = useMemo<ChecklistDisplayRow[]>(() => {
    if (!query.data) return [];
    const list: ChecklistDisplayRow[] = [];
    for (const group of query.data.groups) {
      list.push({ kind: "group", group });
      for (const item of group.types) {
        list.push({ kind: "type", item });
      }
    }
    return list;
  }, [query.data]);

  const columns = useMemo(
    () => buildChecklistColumns(expanded, toggle),
    [expanded],
  );

  if (query.isError) {
    return <QueryError query={query} title="Checklists" />;
  }
  if (!query.data) {
    return (
      <div className="grid gap-2 py-4">
        <output className="sr-only">Reading checklists</output>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  }

  return (
    <section aria-label="Checklists" className="grid min-w-0 gap-3 py-3">
      <p className="text-xs text-muted-foreground">
        {countLabel(query.data.totalTypes, "record type")} grouped by domain.
        Expand any type to see its checks, weights, and live passing counts for
        records you can open.
      </p>
      <StaticTable
        rows={rows}
        rowKey={(row) =>
          row.kind === "group" ? `group:${row.group.id}` : row.item.entity
        }
        columns={columns}
        containerClassName="rounded-well border border-hairline-soft bg-sheet"
        rowClassName={(row) =>
          row.kind === "group" ? "hover:bg-transparent" : undefined
        }
        rowDetail={(row) =>
          row.kind === "type" && expanded[row.item.entity] ? (
            <TypeChecklistDetail item={row.item} />
          ) : null
        }
      />
    </section>
  );
}
