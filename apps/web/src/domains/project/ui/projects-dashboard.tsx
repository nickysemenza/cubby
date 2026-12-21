import { optionPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { lazy, type MouseEvent, Suspense, useCallback, useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ProjectSiteList } from "~/entity/components/project-sites";
import { RecordMark } from "~/entity/components/record-mark";
import { entities, entityDetailParams } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type {
  ListSearch,
  ListSlotProps,
} from "~/entity/entity-list/list-slot-types";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { getEntityFilters } from "~/entity/filter-manifest";
import {
  decodeFilters,
  encodeFilters,
  filterGetterFromColumnFilters,
} from "~/entity/filters";
import type { PreviewPresentation } from "~/entity/hooks/use-entity-preview";
import { type ProjectImageSummaries } from "~/entity/image-queries";
import { useEntityMetadata } from "~/entity/metadata";
import { SavedViewsMenu } from "~/entity/table/data-table-views";
import { FilterPills } from "~/entity/table/filter-pills";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { image } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { EChartBulletBar } from "~/ui/data-ink/spark-echarts";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";
import { Image } from "~/ui/domain/image";
import { type KeyNumber, KeyNumbers } from "~/ui/domain/key-numbers";
import { KindTag } from "~/ui/domain/option-glyph";
import { StateBadge } from "~/ui/domain/state-badge";
import { DateIcon } from "~/ui/icons/date.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { ProjectIcon } from "~/ui/icons/project.gen";
import { WalletIcon } from "~/ui/icons/wallet.gen";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { Badge } from "~/ui/primitives/badge";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { DashboardSectionLoading } from "~/ui/primitives/loading-skeletons";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Grid } from "~/ui/surfaces/grid";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { TaskStatusBoard } from "./charts/task-status-board";
import {
  DASHBOARD_KIND_FILTER,
  dashboardFilterOptions,
  projectDashboardFilterSpecs,
  projectDashboardScope,
} from "./dashboard-filters";
import { NeedsAttention } from "./needs-attention";
import type { ProjectPortfolioAnalyticsViewProps } from "./project-portfolio-analytics-view";
import { StatusIcon } from "./shared";

// Portfolio analytics is one optional interaction: keep its charting code out
// charts in one lazy module so selecting Analytics has one predictable fetch.
const ProjectAnalytics = lazy(() =>
  import("./project-portfolio-analytics-view").then((m) => ({
    default: m.ProjectPortfolioAnalyticsView,
  })),
);

/** The two project dashboard slots declared beside the ordinary list. */
export type DashboardView = "overview" | "analytics";

/** Cover image (first attached image) per project id — keyed lookup for the gallery/overview cards. */
type CoverImages = ProjectImageSummaries;

const NO_PROJECT_IDS: string[] = [];
const NO_PROJECTS: ProjectOut[] = [];
const NO_SORT: [] = [];
const REPLACE = { replace: true } as const;

export function ProjectsDashboard({
  view,
  search,
  navigate,
}: ListSlotProps & { view: DashboardView }) {
  return <MainDashboard view={view} search={search} navigate={navigate} />;
}

/**
 * `dashboardSummary` is fetched for both of these views — it's the
 * bounded, cheap Overview read (summary counts, filtered project list w/
 * rollups, task-status breakdown, upcoming tasks, Needs Attention, filter
 * options), and Overview reuses its `projects` list rather than issuing
 * their own query. Only `portfolioAnalytics` (chart aggregates) and the
 * Data's three lists issue their own paginated server reads. The dashboard
 * summary is never used as a browser-side membership oracle for them.
 *
 * The scope is the project list's own manifest filters in the URL, so the
 * table, Overview and Analytics read one link the same way.
 */
function MainDashboard({
  view,
  search,
  navigate,
}: ListSlotProps & { view: DashboardView }) {
  const queryClient = useQueryClient();
  useEntityMetadata("project");
  const scopeSpecs = useMemo(
    () => projectDashboardFilterSpecs(getEntityFilters(queryClient, "project")),
    [queryClient],
  );
  const scopeInput = useMemo(
    () => projectDashboardScope(scopeSpecs, search),
    [scopeSpecs, search],
  );
  const onSearchChange = useCallback(
    (params: Record<string, string | undefined>) => navigate(params, REPLACE),
    [navigate],
  );

  const dashboardQuery = useQuery({
    ...project.dashboardSummary.queryOptions(scopeInput),
  });

  // Chart aggregates are ONLY fetched once the Analytics tab is actually
  // selected — the whole point of splitting `project.dashboard` in two.
  const analyticsQuery = useQuery({
    ...entityReport.get.queryOptions({
      slot: "project.analytics",
      scope: { kind: "list", entity: "project", filters: scopeInput },
    }),
    enabled: view === "analytics",
  });

  const projects = dashboardQuery.data?.projects ?? NO_PROJECTS;

  // Overview's project cards show cover images; Analytics does not render
  // views don't render any project cards, so skip the query entirely there.
  const showImages = view === "overview";
  const imageProjectIds = showImages
    ? projects.map((p) => p.id)
    : NO_PROJECT_IDS;
  const { data: coverImages } = useQuery({
    ...image.projectSummaries.queryOptions({
      projectIds: imageProjectIds,
    }),
    enabled: imageProjectIds.length > 0,
  });

  const data = dashboardQuery.data;

  // The filter bar is hoisted above the loading gate below — it reflects URL
  // state that's already known before the query resolves, so it shouldn't
  // pop in after the rest of the page.
  return (
    <Stack>
      {dashboardQuery.isError && (
        <ErrorDisplay
          error={dashboardQuery.error}
          title="the latest project dashboard"
          onRetry={() => void dashboardQuery.refetch()}
        />
      )}
      <DashboardFilterBar
        search={search}
        onSearchChange={onSearchChange}
        filterOptions={data?.filterOptions}
      />

      {view === "analytics" ? (
        <AnalyticsView
          data={analyticsQuery.data}
          isLoading={analyticsQuery.isLoading}
          error={analyticsQuery.error}
          onRetry={() => void analyticsQuery.refetch()}
        />
      ) : data ? (
        <OverviewView data={data} coverImages={coverImages} />
      ) : dashboardQuery.isError ? null : (
        <DashboardSkeleton />
      )}
    </Stack>
  );
}

const NO_ROSTER: readonly string[] = [];

/**
 * Kind pills, the manifest filter bar and saved views over the URL scope.
 * The bar's chips name every active filter, "is not" sides included.
 */
function DashboardFilterBar({
  search,
  onSearchChange,
  filterOptions,
}: {
  search: ListSearch;
  onSearchChange: (params: Record<string, string | undefined>) => void;
  filterOptions: ProjectDashboardSummaryOut["filterOptions"] | undefined;
}) {
  const queryClient = useQueryClient();
  const years = filterOptions?.years ?? NO_ROSTER;
  const locations = filterOptions?.locations ?? NO_ROSTER;
  const completionYears = filterOptions?.completionYears ?? NO_ROSTER;
  const specs = useMemo(
    () =>
      projectDashboardFilterSpecs(
        getEntityFilters(queryClient, "project"),
        years,
      ),
    [queryClient, years],
  );
  const runtimeOptions = useMemo(
    () =>
      dashboardFilterOptions(specs, {
        locations,
        completionYear: completionYears,
      }),
    [specs, locations, completionYears],
  );
  const pillSearch = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(search).flatMap(([key, value]) =>
          typeof value === "string" ? [[key, value]] : [],
        ),
      ),
    [search],
  );
  const columnFilters = useMemo(
    () => decodeFilters(specs, search),
    [specs, search],
  );
  const kindSpec = specs.find(
    (spec) => spec.columnId === DASHBOARD_KIND_FILTER,
  );

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {kindSpec && (
        <FilterPills
          spec={kindSpec}
          search={pillSearch}
          onSearchChange={onSearchChange}
          label="Project kinds shown"
        />
      )}
      <ManifestFilterBar
        specs={specs}
        filterOptions={runtimeOptions}
        search={search}
        onSearchChange={onSearchChange}
      />
      <SavedViewsMenu
        entity="project"
        columnFilters={columnFilters}
        sorting={NO_SORT}
        onApplyFilters={(viewFilters) =>
          onSearchChange(
            encodeFilters(specs, filterGetterFromColumnFilters(viewFilters)),
          )
        }
        onApplySort={() => undefined}
      />
    </div>
  );
}

function OverviewView({
  data,
  coverImages,
}: {
  data: ProjectDashboardSummaryOut;
  coverImages: CoverImages | undefined;
}) {
  const summaryItems = useMemo<KeyNumber[]>(
    () => [
      { label: "Active projects", value: data.summary.activeProjectCount },
      { label: "Open tasks", value: data.summary.openTaskCount },
      {
        label: "Spend",
        value: formatCurrency(data.summary.actualSpend),
        money: true,
        context:
          [
            data.summary.committedSpend > 0
              ? `+${formatCurrency(data.summary.committedSpend)} committed`
              : null,
            data.summary.unpricedExpenseCount > 0
              ? `${countLabel(data.summary.unpricedExpenseCount, "unpriced expense")} not counted`
              : null,
          ]
            .filter((part) => part !== null)
            .join(" · ") || undefined,
      },
      {
        label: "Estimate",
        value:
          data.summary.estimateTotal != null
            ? formatCurrency(data.summary.estimateTotal)
            : "—",
        money: true,
        context:
          [
            data.summary.estimateUpperTotal === null
              ? null
              : `up to ${formatCurrency(data.summary.estimateUpperTotal)}`,
            data.summary.estimateCoverage.projectsWithEstimate <
            data.summary.estimateCoverage.projectsInScope
              ? `covers ${data.summary.estimateCoverage.projectsWithEstimate} of ${data.summary.estimateCoverage.projectsInScope} projects`
              : null,
          ]
            .filter((part) => part !== null)
            .join(" · ") || undefined,
      },
      {
        // Portfolio equivalent of the per-project budget's "Committed"
        // figure, split forward by day window (90d is the headline since it's
        // the widest — the sub-line breaks out how much of it lands sooner).
        label: "Committed (90d)",
        value: formatCurrency(data.summary.forwardCommittedSpend.in90Days),
        money: true,
        context:
          data.summary.forwardCommittedSpend.in90Days > 0
            ? `${formatCurrency(data.summary.forwardCommittedSpend.in30Days)} in 30d · ${formatCurrency(data.summary.forwardCommittedSpend.in60Days)} in 60d`
            : undefined,
      },
    ],
    [data.summary],
  );

  return (
    <Stack className="pt-3">
      {/* Figures first: the portfolio at a glance, then what needs a hand,
          then the work and the projects themselves. */}
      <KeyNumbers
        layout="strip"
        label="Portfolio summary"
        items={summaryItems}
      />

      <NeedsAttention
        items={data.attention}
        incompleteCount={data.attentionIncompleteProjectIds.length}
      />

      <NextWork tasks={data.nextTasks} />

      {/* "Projects", not "Active projects" — the summary tile above already
          says that; identical text on both would be a strict-mode-locator
          collision in e2e tests and a redundant label for a real reader. */}
      <Section
        headingAs="h2"
        title="Projects"
        count={data.projects.length}
        actions={
          data.completedCount > 0 ? (
            <Link
              to="/projects"
              search={{ view: "table", statuses: "done" }}
              className="text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              {countLabel(data.completedCount, "completed project")} — view
              completed →
            </Link>
          ) : undefined
        }
      >
        <ProjectCards projects={data.projects} coverImages={coverImages} />
      </Section>

      <Section
        headingAs="h2"
        title="Task status"
        caption="Projects with the most open work first"
      >
        <TaskStatusBoard
          breakdown={data.taskStatusByProject}
          projects={data.projects}
        />
      </Section>
    </Stack>
  );
}

function NextWork({ tasks }: { tasks: TaskOut[] }) {
  const projectRefs = useMemo(
    () =>
      tasks.flatMap((task) => {
        const effectiveTaskProjectId = fieldValueOf(task.fields.projectId);
        return effectiveTaskProjectId
          ? [
              {
                entityKind: "project" as const,
                entityId: effectiveTaskProjectId,
              },
            ]
          : [];
      }),
    [tasks],
  );
  const projectImages = useEntityDisplayImages(projectRefs);

  return (
    <Section
      headingAs="h2"
      title="Next work"
      count={tasks.length}
      caption="Upcoming actionable tasks across your projects"
    >
      {tasks.length === 0 ? (
        <EmptyState size="inline">
          No upcoming actionable tasks in these projects.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border">
          {tasks.map((task) => {
            const effectiveTaskProjectId = fieldValueOf(task.fields.projectId);
            return (
              <Row
                key={task.id}
                as="li"
                align="center"
                gap="sm"
                className="min-h-(--table-row-height) py-1 text-sm"
              >
                <StatusIcon status={task.status} />
                <EntityRefLink
                  entity="task"
                  id={task.id}
                  name={task.name}
                  bare
                  className="truncate"
                />
                {task.projectName && effectiveTaskProjectId && (
                  <span className="max-w-40 min-w-0 text-xs text-muted-foreground">
                    <EntityRefLink
                      displayImage={
                        projectImages[
                          entityDisplayImageKey({
                            entityKind: "project",
                            entityId: effectiveTaskProjectId,
                          })
                        ] ?? null
                      }
                      entity="project"
                      data={{
                        id: effectiveTaskProjectId,
                        name: task.projectName,
                      }}
                    />
                  </span>
                )}
                {(task.due?.start ?? null) && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    <DateDisplay
                      start={task.due?.start ?? null}
                      end={task.due?.end ?? null}
                    />
                  </span>
                )}
              </Row>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function AnalyticsView(props: ProjectPortfolioAnalyticsViewProps) {
  return (
    <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
      <ProjectAnalytics {...props} />
    </Suspense>
  );
}

function ProjectCards({
  projects,
  coverImages,
}: {
  projects: ProjectOut[];
  coverImages: CoverImages | undefined;
}) {
  if (projects.length === 0) {
    return (
      <EmptyState
        size="page"
        icon={ProjectIcon}
        description="Adjust your filters."
      >
        No projects found
      </EmptyState>
    );
  }

  return (
    <Grid cols="cards3">
      {projects.map((project) => {
        const cover = coverImages?.[project.id]?.[0];
        return (
          <ProjectCard
            key={project.id}
            project={project}
            coverUrl={cover ? publicImageUrl(cover) : undefined}
          />
        );
      })}
    </Grid>
  );
}

type ProjectCardInspection = {
  row: Pick<
    CubbyRow<ProjectOut>,
    "id" | "getIsSelected" | "getToggleSelectedHandler"
  >;
  currentRowId: string | undefined;
  presentation: PreviewPresentation;
  onRowClick: () => void;
  onRowHover: () => void;
  onRowHoverEnd: () => void;
};

function ProjectCard({
  project,
  coverUrl,
  inspection,
}: {
  project: ProjectOut;
  coverUrl: string | undefined;
  inspection?: ProjectCardInspection;
}) {
  const effectiveProjectEmoji = fieldValueOf(project.fields.emoji);
  const effectiveProjectKind = fieldValueOf(project.fields.kind);
  const kindOption = selectControlOptions.projectKind.find(
    ({ value }) => value === effectiveProjectKind,
  );
  const statusOption = selectControlOptions.projectStatus.find(
    ({ value }) => value === project.status,
  );
  const effectiveProjectLocations = fieldValueOf(project.fields.locations);

  // subtree degenerates to the project's own numbers for a leaf project (see
  // subtree.ts), so this is safe to use uniformly rather than branching on
  // subtree.projectCount. `actualSpent` (money out, excluding planned +
  // contributions) mirrors the detail hero / table "Actual" — using the net
  // `spent` here would fold planned spend and negative contributions into the
  // badge (e.g. a −$75k contribution reading as "-$65,000 spent").
  const rollup = fieldValueOf(project.fields.rollup);
  const dateWindow = fieldValueOf(project.fields.dateWindow);
  const spent = rollup?.subtree.actualSpent;
  // Only an entered budget covers the whole subtree shown on the card; the
  // rollup adds any sub-project marked extra to it.
  const estimate =
    project.costEstimate == null
      ? null
      : (rollup?.subtree.costEstimate ?? project.costEstimate);
  const hasEstimate = estimate != null;
  const overBudget = estimate != null && spent != null && spent > estimate;
  // Same subtree scope as the spend badge: a parent card counts its
  // sub-projects' tasks too, and says so in the meter's title.
  const tasks = rollup?.subtree;
  const current =
    inspection != null && inspection.currentRowId === inspection.row.id;
  const selected = inspection?.row.getIsSelected() ?? false;
  const handleProjectClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!inspection) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)
      return;
    inspection.onRowClick();
  };

  return (
    <Panel
      tone="default"
      headingAs="h3"
      media={
        coverUrl ? (
          <div className="relative aspect-[16/9] w-full overflow-hidden">
            <Image
              src={coverUrl}
              alt=""
              displayWidth={400}
              className="absolute inset-0 h-full w-full object-cover"
            />
          </div>
        ) : undefined
      }
      title={
        <Link
          to={entities.project.routes.detail}
          params={entityDetailParams(project.id)}
          aria-current={current ? "true" : undefined}
          className="inline-flex max-w-full min-w-0 items-center gap-2"
          onClick={(event) => event.stopPropagation()}
        >
          <RecordMark
            entity="project"
            emoji={effectiveProjectEmoji}
            size={20}
          />
          <span className="truncate">{project.name}</span>
        </Link>
      }
      caption={
        statusOption && (
          <StateBadge option={statusOption} phase={optionPhase(statusOption)} />
        )
      }
      data-current={current || undefined}
      className={cn(
        "relative transition-colors hover:bg-well/50",
        current && "border-primary/50 bg-primary/[0.035]",
        selected && "ring-1 ring-primary/30",
      )}
      onClick={handleProjectClick}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") inspection?.onRowHover();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") inspection?.onRowHoverEnd();
      }}
      onFocus={() => inspection?.onRowHover()}
      onBlur={() => inspection?.onRowHoverEnd()}
    >
      {inspection ? (
        <div
          role="presentation"
          className="absolute top-0 right-0 z-10 flex min-h-11 min-w-11 items-center justify-center"
          onClick={(event) => event.stopPropagation()}
        >
          <Checkbox
            checked={selected}
            aria-label={`Select ${project.name}`}
            onCheckedChange={(checked, details) =>
              inspection.row.getToggleSelectedHandler({
                selectChildren: false,
              })({
                target: { checked },
                nativeEvent: details.event,
              })
            }
          />
        </div>
      ) : null}
      <Row wrap gap="sm">
        {kindOption && <KindTag option={kindOption} />}
        {effectiveProjectLocations?.length ? (
          <ProjectSiteList names={effectiveProjectLocations} />
        ) : null}
        <FieldValueMark envelope={project.fields.rollup}>
          {hasEstimate && (
            <Badge variant="outline">
              <MoneyIcon className="size-3" />
              {formatCurrency(estimate)}
            </Badge>
          )}
          {spent != null && spent !== 0 && (
            <Badge
              variant={
                hasEstimate
                  ? overBudget
                    ? "destructive"
                    : "positive"
                  : "outline"
              }
            >
              <WalletIcon className="size-3" />
              {formatCurrency(spent)} spent
            </Badge>
          )}
        </FieldValueMark>
        <FieldValueMark envelope={project.fields.dateWindow}>
          {(dateWindow?.effectiveStart || dateWindow?.effectiveEnd) && (
            <Badge variant="outline">
              <DateIcon className="size-3" />
              <DateDisplay
                start={dateWindow.effectiveStart}
                end={dateWindow.effectiveEnd}
              />
            </Badge>
          )}
        </FieldValueMark>
      </Row>
      {rollup && estimate != null && estimate > 0 && (
        <BudgetBullet
          actual={rollup.subtree.actualSpent}
          committed={rollup.subtree.committedSpent}
          budget={estimate}
          subtree={rollup.subtree.projectCount > 0}
        />
      )}
      {tasks && tasks.taskCount > 0 && (
        <div
          className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"
          title={`${tasks.doneTaskCount} of ${tasks.taskCount} tasks done${
            tasks.projectCount > 0 ? ", sub-projects included" : ""
          }`}
        >
          <MeterBar
            value={tasks.doneTaskCount}
            max={tasks.taskCount}
            size="xs"
            className="flex-1"
            fillClassName="bg-progress-done"
          />
          <FieldValueMark envelope={project.fields.rollup}>
            <span className="shrink-0">
              <span className="font-mono tabular-nums">
                {tasks.doneTaskCount}/{tasks.taskCount}
              </span>{" "}
              tasks
            </span>
          </FieldValueMark>
        </div>
      )}
    </Panel>
  );
}

/** Money out against the entered budget: settled actual, hatched committed
 * (future-dated planned spend) and the budget tick. Credits are left out, as
 * on the spend badge. */
function BudgetBullet({
  actual,
  committed,
  budget,
  subtree,
}: {
  actual: number;
  committed: number;
  budget: number;
  subtree: boolean;
}) {
  const scope = subtree ? ", sub-projects included" : "";
  const label =
    `${formatCurrency(actual)} spent` +
    (committed > 0 ? `, ${formatCurrency(committed)} committed` : "") +
    ` of a ${formatCurrency(budget)} budget${scope}`;
  return (
    <div
      className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"
      title={label}
    >
      <EChartBulletBar
        actual={actual}
        committed={committed > 0 ? committed : null}
        target={budget}
        max={Math.max(budget, actual + committed)}
        width="100%"
        height={14}
        label={label}
        className="min-w-0 flex-1"
      />
      <span className="shrink-0 font-mono tabular-nums">
        {formatPercent((actual + committed) / budget, {
          maximumFractionDigits: 0,
        })}{" "}
        <span className="font-sans">of budget</span>
      </span>
    </div>
  );
}

function DashboardSkeleton() {
  return <DashboardSectionLoading label="Loading project work…" sections={4} />;
}

type ProjectOut = DetailRecordOf<"project">;
type TaskOut = DetailRecordOf<"task">;

type ProjectDashboardSummaryOut = Awaited<
  ReturnType<typeof project.dashboardSummary.call>
>;
