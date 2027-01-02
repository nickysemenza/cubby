import type { Entity } from "@cubby/schemas/entity";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import {
  EntityIcon,
  browserEntityDefinition,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { Facts as SharedFacts } from "~/ui/domain/facts";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { buttonVariants } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { domainWayfinding } from "~/ui/surfaces/domain-wayfinding";
import { SidePanel, useTableRowStep } from "~/ui/surfaces/side-panel";

import {
  DETAIL_STATUS_LABEL,
  type OverrideComparison,
  type SchemaEntity,
  relationStatusClass,
} from "./entity-schema-model";
import { schemaEntityQueryOptions } from "./schema-presentation";

const dash = <span className="text-muted-foreground">—</span>;
const cell = "border-b border-border/60 px-2 py-1 align-top";
const head =
  "h-7 border-b border-border bg-muted px-2 text-left text-sm font-medium text-muted-foreground";

/** Selecting another entity inside the panel keeps the user in the sheet;
 * the full page navigates between schema pages instead. */
type EntityTarget = (entity: Entity) => ReactNode;

function panelTarget(onSelect: (entity: Entity) => void): EntityTarget {
  return function renderPanelTarget(entity) {
    return (
      <button
        type="button"
        className="font-mono hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => onSelect(entity)}
      >
        {entity}
      </button>
    );
  };
}

const pageTarget: EntityTarget = (entity) => (
  <Link
    to="/system/schema/$entity"
    params={{ entity }}
    className="font-mono hover:underline"
  >
    {entity}
  </Link>
);

function Heading({ title, count }: { title: string; count: number }) {
  return (
    <h3 className="flex items-baseline gap-2 text-sm font-semibold">
      {title}
      <span className="font-mono font-normal text-muted-foreground tabular-nums">
        {count}
      </span>
    </h3>
  );
}

function SavedViewChips({ presentation }: { presentation: SchemaEntity }) {
  const views = presentation.savedViews;
  if (views.length === 0) return dash;
  return (
    <div className="flex flex-wrap gap-1">
      {views.map((view) => (
        <Badge key={view.label} variant="outline" className="text-2xs">
          {view.label}
        </Badge>
      ))}
    </div>
  );
}

/** A two-column property sheet: label column, value column, hairline rows. */
function SchemaFacts({
  presentation,
  wide,
}: {
  presentation: SchemaEntity;
  wide?: boolean;
}) {
  const row = presentation.row;
  const entity = row.entity;
  const route = isBrowserRoutedEntity(entity)
    ? browserEntityDefinition(entity).routes
    : null;
  const repository = presentation.repository;
  const facts: readonly [string, ReactNode][] = [
    ["Code", row.code ?? dash],
    ["Legacy code", row.legacy ?? dash],
    ["Storage table", row.table ?? dash],
    ["Domain", row.domain ? domainWayfinding(row.domain).label : "Shared"],
    ["Routes", route ? `${route.list} · ${route.detail}` : "workflow owned"],
    ["Detail", `${formatCount(presentation.detail.sections.length)} sections`],
    [
      "Relation tables",
      `${formatCount(row.tables.declared)} declared · ${formatCount(row.tables.derived)} derived · ${formatCount(row.tables.omitted)} omitted`,
    ],
    [
      "Filters",
      `${formatCount(row.filters)} total · ${formatCount(row.idFilters)} ID`,
    ],
    [
      "Search",
      row.search === "semantic"
        ? "lexical + semantic"
        : row.search === "lexical"
          ? "lexical only"
          : "not searchable",
    ],
    [
      "Delete / merge",
      `${row.deleteMode ?? "none"} · ${row.merge ? "merge" : "no merge"}`,
    ],
    [
      "MCP",
      `${row.mcpOwner ?? "none"} · ${row.mcpOperations.join(", ") || "no operations"}`,
    ],
    ["Native calls", row.native ?? dash],
    ["Web only (native hands off)", row.nativeHandoffs ?? dash],
    [
      "Repository port",
      repository
        ? `${repository.module}#${repository.export}`
        : "none (external workflow)",
    ],
    [
      "Printed labels",
      entity === "product" || entity === "location" ? "yes" : "no",
    ],
  ];
  return (
    <SharedFacts
      layout="inline"
      facts={facts.map(([label, value]) => ({
        label,
        value,
        className: "min-w-0 break-words font-mono text-sm tabular-nums",
      }))}
      className={cn(
        "grid grid-cols-1 gap-x-6 border-y border-border/60 py-1",
        wide && "lg:grid-cols-2",
      )}
    />
  );
}

/** `invalid`: the manifest does not compile without this input. */
function OutcomeBadge({ status }: { status: OverrideComparison["status"] }) {
  return status === "invalid" ? (
    <Badge variant="secondary" className="text-2xs" title={REQUIRED_TITLE}>
      required
    </Badge>
  ) : (
    <Badge variant="outline" className="text-2xs">
      changes default
    </Badge>
  );
}

const REQUIRED_TITLE =
  "Removing this input fails compilation; the compiler has no valid default.";

function Overrides({
  presentation,
  full,
}: {
  presentation: SchemaEntity;
  full?: boolean;
}) {
  const overrides = presentation.overrides;
  if (overrides.length === 0)
    return <EmptyState size="inline">No overrides declared.</EmptyState>;
  if (!full)
    return (
      <ul className="border-t border-border/60 text-sm">
        {overrides.map((override) => (
          <li
            key={override.path}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 border-b border-border/60 py-1"
          >
            <div className="min-w-0">
              <div className="font-mono text-2xs break-all">
                {override.path}
              </div>
              <code
                className="block truncate font-mono text-2xs text-muted-foreground"
                title={override.declared}
              >
                {override.declared}
              </code>
            </div>
            <OutcomeBadge status={override.status} />
          </li>
        ))}
      </ul>
    );
  return (
    <StaticTable
      className="w-full table-fixed border-collapse text-sm"
      rows={overrides}
      rowKey={(override) => override.path}
      columns={(col) => [
        col.text("Override path", (override) => override.path, {
          headClassName: cn(head, "w-[26%]"),
          cellClassName: cn(cell, "font-mono text-2xs break-all"),
        }),
        {
          id: "column-1",
          header: "Declared",
          headClassName: cn(head, "w-[30%]"),
          cellClassName: cell,
          cell: (override) => (
            <pre className="max-h-48 overflow-auto font-mono text-2xs break-all whitespace-pre-wrap">
              {override.declared}
            </pre>
          ),
        },
        {
          id: "column-2",
          header: "Without override",
          headClassName: cn(head, "w-[30%]"),
          cellClassName: cell,
          cell: (override) =>
            override.without === null ? (
              <span className="text-2xs text-muted-foreground">
                No valid value
                {override.reason && (
                  <span className="mt-0.5 block text-destructive">
                    {override.reason}
                  </span>
                )}
              </span>
            ) : (
              <pre className="max-h-48 overflow-auto font-mono text-2xs break-all whitespace-pre-wrap">
                {override.without}
              </pre>
            ),
        },
        col.text(
          "Outcome",
          (override) => <OutcomeBadge status={override.status} />,
          { headClassName: cn(head, "w-[14%]"), cellClassName: cell },
        ),
      ]}
    />
  );
}

function Relations({
  presentation,
  target,
  full,
}: {
  presentation: SchemaEntity;
  target: EntityTarget;
  full?: boolean;
}) {
  const relationships = presentation.relationships;
  if (relationships.length === 0)
    return (
      <p className="text-xs text-muted-foreground">
        {presentation.row.entity} declares no relations.
      </p>
    );
  return (
    <section
      aria-label="Entity relations"
      className="max-h-[65dvh] overflow-auto overscroll-contain rounded-chip"
    >
      <StaticTable
        className="w-full table-auto border-collapse text-sm"
        containerClassName="overflow-visible [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-20"
        rows={relationships}
        rowKey={(relation) => relation.key}
        columns={(col) => [
          col.text("Key", (relation) => relation.key, {
            rowHeader: true,
            headClassName: cn(head, "sticky left-0 z-10 bg-card"),
            cellClassName: cn(
              cell,
              "sticky left-0 z-10 max-w-[min(40dvw,15rem)] bg-card font-mono [overflow-wrap:anywhere] whitespace-normal",
            ),
          }),
          {
            id: "column-1",
            header: "Target",
            headClassName: head,
            cellClassName: cell,
            cell: (relation) => (
              <span className="inline-flex items-center gap-1.5">
                <EntityIcon
                  entity={relation.target}
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                />
                {target(relation.target)}
              </span>
            ),
          },
          col.text("Card.", (relation) => relation.cardinality, {
            headProps: { className: head, title: "Cardinality" },
            cellClassName: cell,
          }),
          col.text(
            "Origin",
            (relation) => (relation.derived ? "derived" : "declared"),
            { hidden: !full, headClassName: head, cellClassName: cell },
          ),
          {
            id: "column-4",
            header: "Detail table",
            headClassName: head,
            cellProps: (relation) => {
              const detail = relation.detail;
              return {
                title: detail.reason,
                className: cn(cell, relationStatusClass(detail.status)),
              };
            },
            cell: (relation) => {
              const detail = relation.detail;
              return (
                <>
                  {DETAIL_STATUS_LABEL[detail.status]}
                  {detail.reason ? (
                    <span className="sr-only"> — {detail.reason}</span>
                  ) : null}
                </>
              );
            },
          },
          {
            id: "column-5",
            header: "Filter",
            hidden: !full,
            headClassName: head,
            cellClassName: cn(cell, "font-mono"),
            cell: (relation) => {
              const detail = relation.detail;
              return detail.descriptor ?? dash;
            },
          },
          {
            id: "column-6",
            header: "Notes",
            hidden: !full,
            headClassName: head,
            cellClassName: cn(cell, "text-muted-foreground"),
            cell: (relation) => {
              const detail = relation.detail;
              return detail.reason ?? relation.label;
            },
          },
        ]}
      />
    </section>
  );
}

function Filters({ presentation }: { presentation: SchemaEntity }) {
  const filters = presentation.filters;
  if (filters.length === 0)
    return <EmptyState size="inline">No filters.</EmptyState>;
  return (
    <StaticTable
      className="w-full table-auto border-collapse text-sm"
      rows={filters}
      rowKey={(filter) => filter.urlKey}
      columns={(col) => [
        {
          id: "column-0",
          header: "URL key",
          headClassName: head,
          cellClassName: cn(cell, "font-mono"),
          cell: (filter) => (
            <span className="inline-flex items-center gap-1.5">
              <AttributeIcon name={filter.icon} />
              {filter.urlKey}
            </span>
          ),
        },
        col.text("Kind", (filter) => filter.kind, {
          headClassName: head,
          cellClassName: cn(cell, "font-mono"),
        }),
        col.text("Field", (filter) => filter.field ?? dash, {
          headClassName: head,
          cellClassName: cn(cell, "font-mono"),
        }),
        col.text("Label", (filter) => filter.label ?? dash, {
          headClassName: head,
          cellClassName: cell,
        }),
      ]}
    />
  );
}

function DetailSectionsTable({ presentation }: { presentation: SchemaEntity }) {
  const sections = presentation.detail.sections;
  return (
    <StaticTable
      className="w-full table-auto border-collapse text-sm"
      rows={sections}
      rowKey={(section) => section.id}
      columns={(col) => [
        col.text("Section", (section) => section.id, {
          headClassName: head,
          cellClassName: cn(cell, "font-mono"),
        }),
        col.text("Kind", (section) => section.kind, {
          headClassName: head,
          cellClassName: cn(cell, "font-mono"),
        }),
        col.text("Title", (section) => section.title ?? dash, {
          headClassName: head,
          cellClassName: cell,
        }),
        col.text("Weight", (section) => section.weight, {
          headClassName: head,
          cellClassName: cell,
        }),
      ]}
    />
  );
}

function Identity({ presentation }: { presentation: SchemaEntity }) {
  const entity = presentation.row.entity;
  return (
    <div className="flex min-w-0 items-start gap-2">
      <EntityIcon entity={entity} className="mt-1 size-5 shrink-0" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-lg leading-tight font-semibold">
            {entity}
          </span>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {presentation.row.code}
          </span>
        </div>
        {presentation.description && (
          <p className="text-xs text-muted-foreground">
            {presentation.description}
          </p>
        )}
      </div>
    </div>
  );
}

/** The docked side panel: a bounded preview of one entity's effective
 * schema, with the full page one click away. */
function SchemaPanel({
  entity,
  onSelect,
  onClose,
}: {
  entity: Entity;
  onSelect: (entity: Entity) => void;
  onClose: () => void;
}) {
  const { data: presentation } = useSuspenseQuery(
    schemaEntityQueryOptions(entity),
  );
  const overrides = presentation.overrides.length;
  const relations = presentation.relationships.length;
  const step = useTableRowStep();
  return (
    <SidePanel
      label={`${entity} schema`}
      title={entity}
      icon={<EntityIcon entity={entity} className="size-5" />}
      code={presentation.row.code ?? undefined}
      onClose={onClose}
      onPrev={() => step(-1)}
      onNext={() => step(1)}
    >
      <div className="space-y-4 p-3">
        {presentation.description && (
          <p className="text-xs text-muted-foreground">
            {presentation.description}
          </p>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Link
            to="/system/schema/$entity"
            params={{ entity }}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            Open schema page
          </Link>
          {isBrowserRoutedEntity(entity) && (
            <Link
              to={browserEntityDefinition(entity).routes.list}
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              Records
              <ExternalLinkIcon />
            </Link>
          )}
        </div>
        <SchemaFacts presentation={presentation} />
        <section className="space-y-1.5">
          <Heading title="Declaration overrides" count={overrides} />
          <Overrides presentation={presentation} />
        </section>
        <section className="space-y-1.5">
          <Heading title="Relations" count={relations} />
          <Relations
            presentation={presentation}
            target={panelTarget(onSelect)}
          />
        </section>
      </div>
    </SidePanel>
  );
}

/** The full schema page body: everything the panel shows, unabridged, plus
 * filters, detail sections, and saved views. */
function SchemaDetail({ entity }: { entity: Entity }) {
  const { data: presentation } = useSuspenseQuery(
    schemaEntityQueryOptions(entity),
  );
  const [section, setSection] = useState<
    "relations" | "overrides" | "filters" | "detail" | "views"
  >("relations");
  const tabs = [
    {
      value: "relations" as const,
      label: `Relations (${presentation.relationships.length})`,
    },
    {
      value: "overrides" as const,
      label: `Overrides (${presentation.overrides.length})`,
    },
    {
      value: "filters" as const,
      label: `Filters (${presentation.filters.length})`,
    },
    {
      value: "detail" as const,
      label: `Detail sections (${presentation.detail.sections.length})`,
    },
    {
      value: "views" as const,
      label: `Saved views (${presentation.savedViews.length})`,
    },
  ];
  return (
    <div className="space-y-5">
      <Identity presentation={presentation} />
      <SchemaFacts presentation={presentation} wide />
      <Picker
        mode="segmented"
        label="Schema detail section"
        compact
        options={tabs}
        value={section}
        onValueChange={(value) => {
          const next = tabs.find((tab) => tab.value === value)?.value;
          if (next) setSection(next);
        }}
      />
      {section === "relations" ? (
        <Relations presentation={presentation} target={pageTarget} full />
      ) : section === "overrides" ? (
        <div className="space-y-2">
          <Description size="2xs">
            Explicit *Override inputs in the entity manifest. Each comparison
            compiles the manifest with that input removed.
          </Description>
          <Overrides presentation={presentation} full />
        </div>
      ) : section === "filters" ? (
        <Filters presentation={presentation} />
      ) : section === "detail" ? (
        <DetailSectionsTable presentation={presentation} />
      ) : (
        <SavedViewChips presentation={presentation} />
      )}
    </div>
  );
}

export function EntitySchemaPanel(props: Parameters<typeof SchemaPanel>[0]) {
  return (
    <QuerySection title="Entity schema" resetKey={props.entity} fallback={null}>
      <SchemaPanel {...props} />
    </QuerySection>
  );
}

export function EntitySchemaDetail(props: { entity: Entity }) {
  return (
    <QuerySection title="Entity schema" resetKey={props.entity} fallback={null}>
      <SchemaDetail {...props} />
    </QuerySection>
  );
}
