import type { EntityRef } from "@cubby/schemas/entity";
import type { FilterPatch } from "@cubby/schemas/entity-definitions/list-filters";
import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";

import { ScheduleCounts } from "~/domains/schedule/ui/schedule-counts";
import {
  ScheduleGrid,
  type ScheduleRow,
} from "~/domains/schedule/ui/schedule-grid";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { useRecordReport } from "~/entity/entity-detail/page/record-report";
import { compileEntityListInput } from "~/entity/entity-list";
import type { ListSlotProps } from "~/entity/entity-list/list-slot-types";
import {
  entityDisplayImageKey,
  type EntityDisplayImageMap,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { flattenUniquePageItems } from "~/entity/hooks/infinite-page-utils";
import { useLoadAllPages } from "~/entity/hooks/use-all-entity-records";
import { useEntityMetadata } from "~/entity/metadata";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { toggleInSet } from "~/lib/toggle-in-set";
import { ForwardIcon } from "~/ui/icons/forward.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Panel } from "~/ui/surfaces/panel";

import {
  buildPortfolioScheduleRows,
  type ProjectScheduleEntry,
  projectScheduleWindow,
  scheduleGridRows,
  visibleScheduleRows,
} from "./project-schedule-model";

const NO_SEEDED_IMAGES: EntityDisplayImageMap = {};
const NO_ROWS: ProjectScheduleEntry[] = [];

function seedProjectImages(
  projects: readonly EntityFieldEnvelopeRead<"project", "list">[],
): EntityDisplayImageMap {
  return Object.fromEntries(
    projects.map((project) => [
      entityDisplayImageKey({ entityKind: "project", entityId: project.id }),
      fieldValueOf(project.fields.displayImages)?.[0] ?? null,
    ]),
  );
}

function ScheduleError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  return (
    <InlineLoadFailure
      error={error}
      title="the project schedule"
      onRetry={retry}
    />
  );
}

function ProjectDependencyInspection({
  entry,
  byId,
  onClose,
}: {
  entry: ProjectScheduleEntry;
  byId: ReadonlyMap<string, ProjectScheduleEntry>;
  onClose: () => void;
}) {
  const relation = (label: string, ids: string[]) => (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-20 text-xs text-muted-foreground">{label}</span>
      {ids.length === 0 ? (
        <span className="text-xs text-muted-foreground">None</span>
      ) : (
        ids.map((id) => (
          <EntityRefLink
            key={id}
            entity={entry.entity}
            id={id}
            name={byId.get(id)?.name}
          />
        ))
      )}
    </div>
  );
  return (
    <Panel
      tone="default"
      render={<section />}
      aria-label={`Dependencies for ${entry.name}`}
      headingAs="h3"
      title={`Dependencies for ${entry.name}`}
      actions={
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="space-y-2">
        {relation("Blocked by", entry.blockedByIds)}
        {relation("Blocking", entry.blockingIds)}
      </div>
    </Panel>
  );
}

function ProjectScheduleSurface({
  allRows,
  rows,
  onToggle,
  ariaLabel,
  seededImages,
  emptyMessage,
}: {
  allRows: ProjectScheduleEntry[];
  rows: ProjectScheduleEntry[];
  onToggle: (id: string) => void;
  ariaLabel: string;
  seededImages: EntityDisplayImageMap;
  emptyMessage: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const byId = useMemo(
    () => new Map(allRows.map((row) => [row.id, row])),
    [allRows],
  );
  const selected = selectedId ? byId.get(selectedId) : undefined;
  const window = useMemo(() => projectScheduleWindow(allRows), [allRows]);
  const refs = useMemo<EntityRef[]>(
    () => allRows.map((row) => ({ entityKind: row.entity, entityId: row.id })),
    [allRows],
  );
  const images = useEntityDisplayImages(refs, seededImages);
  const stats = useMemo(
    () =>
      [
        {
          one: "project",
          many: "projects",
          value: allRows.filter((row) => row.entity === "project").length,
        },
        {
          one: "task",
          many: "tasks",
          value: allRows.filter((row) => row.entity === "task").length,
        },
        {
          many: "without dates",
          value: allRows.filter((row) => row.segments.length === 0).length,
        },
        {
          many: "with dependencies",
          value: allRows.filter(
            (row) => row.blockedByIds.length + row.blockingIds.length > 0,
          ).length,
        },
      ].filter(({ value }) => value > 0),
    [allRows],
  );
  const renderLabel = useCallback(
    (row: ScheduleRow) => {
      const entry = byId.get(row.id);
      if (!entry) return row.name;
      const count = entry.blockedByIds.length + entry.blockingIds.length;
      return (
        <span className="flex w-full min-w-0 items-center gap-1">
          <EntityRefLink
            entity={entry.entity}
            id={entry.id}
            name={entry.name}
            displayImage={
              images[
                entityDisplayImageKey({
                  entityKind: entry.entity,
                  entityId: entry.id,
                })
              ] ?? null
            }
            className="min-w-0 flex-1"
          />
          {count > 0 && (
            <button
              type="button"
              aria-label={`Inspect dependencies for ${entry.name}`}
              aria-pressed={selectedId === entry.id}
              title={`${count} dependencies`}
              onClick={() =>
                setSelectedId((current) =>
                  current === entry.id ? null : entry.id,
                )
              }
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6"
            >
              <GraphIcon className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </span>
      );
    },
    [byId, images, selectedId],
  );

  if (allRows.length === 0)
    return <EmptyState size="inline">{emptyMessage}</EmptyState>;

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <ScheduleCounts label={`${allRows.length} activities`} items={stats} />
        <span className="inline-flex items-center gap-1 max-sm:hidden">
          Open a name for its record{" "}
          <ForwardIcon className="size-3" aria-hidden="true" />
        </span>
      </div>
      {selected && (
        <ProjectDependencyInspection
          entry={selected}
          byId={byId}
          onClose={() => setSelectedId(null)}
        />
      )}
      <ScheduleGrid
        rows={scheduleGridRows(rows)}
        window={window}
        ariaLabel={ariaLabel}
        renderLabel={renderLabel}
        onToggle={onToggle}
        onRowActivate={(row) => {
          const entry = byId.get(row.id);
          if (entry && entry.blockedByIds.length + entry.blockingIds.length > 0)
            setSelectedId(entry.id);
        }}
      />
    </div>
  );
}

export function ProjectScheduleListSlot({ search }: ListSlotProps) {
  const queryClient = useQueryClient();
  useEntityMetadata("project");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const input = useMemo(() => {
    const routeFilters: FilterPatch = {};
    for (const [key, value] of Object.entries(search)) {
      const parsed = z.string().safeParse(value);
      if (parsed.success) routeFilters[key] = parsed.data;
    }
    const listInput = compileEntityListInput(
      queryClient,
      "project",
      routeFilters,
      {
        pageSize: MAX_PAGE_SIZE,
      },
    );
    return {
      filters: listInput.filters,
      sort: listInput.sort,
      pagination: { pageIndex: 0, pageSize: MAX_PAGE_SIZE },
    };
  }, [queryClient, search]);
  const query = useInfiniteQuery(
    project.tree.infiniteQueryOptions(input, {
      pageParamSchema: z.number().int().nonnegative(),
      initialPageParam: 0,
      page: (first, pageIndex) => ({
        ...first,
        pagination: { ...first.pagination, pageIndex },
      }),
      getNextPageParam: (page) => {
        const { pageIndex, hasNextPage } = page.meta;
        return hasNextPage ? pageIndex + 1 : undefined;
      },
    }),
  );
  useLoadAllPages(query);
  const projects = useMemo(
    () => flattenUniquePageItems(query.data?.pages),
    [query.data],
  );
  const allRows = useMemo(
    () => buildPortfolioScheduleRows(projects),
    [projects],
  );
  const rows = useMemo(
    () => visibleScheduleRows(allRows, collapsed),
    [allRows, collapsed],
  );
  const seededImages = useMemo(() => seedProjectImages(projects), [projects]);
  const toggle = useCallback((id: string) => {
    setCollapsed((current) => toggleInSet(current, id));
  }, []);

  if (query.isError)
    return (
      <ScheduleError
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  if (query.isPending || query.hasNextPage || query.isFetchingNextPage) {
    return (
      <output className="block p-4 text-sm text-muted-foreground">
        Loading the full project schedule…
      </output>
    );
  }
  return (
    <ProjectScheduleSurface
      allRows={allRows}
      rows={rows}
      onToggle={toggle}
      ariaLabel="Project schedule"
      seededImages={seededImages}
      emptyMessage="No projects match these filters."
    />
  );
}

export function ProjectScheduleDetail({
  projectId,
  name,
}: {
  projectId: string;
  name: string;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const query = useRecordReport("project.schedule", projectId);
  const block = query.blocks.find((entry) => entry.kind === "schedule");
  const allRows: ProjectScheduleEntry[] = block?.rows ?? NO_ROWS;
  const rows = useMemo(
    () => visibleScheduleRows(allRows, collapsed),
    [allRows, collapsed],
  );
  const toggle = useCallback((id: string) => {
    setCollapsed((current) => toggleInSet(current, id));
  }, []);

  const failure = query.error ? (
    <ScheduleError error={query.error} retry={query.refetch} />
  ) : null;
  if (failure && !query.loaded) return failure;
  if (query.isPending) {
    return (
      <output className="block p-4 text-sm text-muted-foreground">
        Loading the full project schedule…
      </output>
    );
  }
  return (
    <>
      {failure}
      <ProjectScheduleSurface
        allRows={allRows}
        rows={rows}
        onToggle={toggle}
        ariaLabel={`${name} schedule`}
        seededImages={NO_SEEDED_IMAGES}
        emptyMessage={`${name} has no tasks or sub-projects to schedule yet.`}
      />
    </>
  );
}

export const ProjectSchedule: DetailSlotComponent<"project"> = ({
  record: project,
}) => <ProjectScheduleDetail projectId={project.id} name={project.name} />;
