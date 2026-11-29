import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import { PROJECT_STATUS_LABELS } from "@cubby/schemas/project-fields";
import { capitalize } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";
import { CalendarIcon } from "@phosphor-icons/react/dist/csr/Calendar";
import { CurrencyDollarIcon } from "@phosphor-icons/react/dist/csr/CurrencyDollar";
import { HammerIcon } from "@phosphor-icons/react/dist/csr/Hammer";
import { WalletIcon } from "@phosphor-icons/react/dist/csr/Wallet";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
  lazy,
  type MouseEvent,
  type ReactNode,
  Suspense,
  useMemo,
} from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordMark } from "~/entity/components/record-mark";
import { entities, entityDetailParams } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import type { PreviewPresentation } from "~/entity/hooks/use-entity-preview";
import { type ProjectImageSummaries } from "~/entity/image-queries";
import { SavedViewsMenu } from "~/entity/table/data-table-views";
import type { ProjectPortfolioAnalyticsViewProps } from "~/features/project/project-portfolio-analytics-view";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { image } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { formatCurrency } from "~/lib/number-format";
import type { CubbyRow } from "~/ui/data-table/table-features";
import { FieldValueMark } from "~/ui/derived/value-mark";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { DashboardSectionLoading } from "~/ui/feedback/loading-skeletons";
import { Grid } from "~/ui/layout/grid";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Image } from "~/ui/media/image";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Skeleton } from "~/ui/primitives/skeleton";
import { type KeyNumber, KeyNumbers } from "~/ui/records/key-numbers";
import { Badge } from "~/ui/reui/badge";
import { DateDisplay } from "~/ui/values/date-display";

import {
  defaultFilters,
  type Filters,
  filtersFromSavedViewFilters,
  filtersFromSearch,
  filtersToScopeInput,
  filtersToSearch,
} from "./dashboard-filter-state";
import { ActiveScopeSummary, DashboardFilters } from "./dashboard-filters";
import { NeedsAttention } from "./needs-attention";
import { StatusIcon } from "./shared";

// Portfolio analytics is one optional interaction: keep all of its Nivo/d3
// charts in one lazy module so selecting Analytics has one predictable fetch.
const ProjectAnalytics = lazy(() =>
  import("./project-portfolio-analytics-view").then((m) => ({
    default: m.ProjectPortfolioAnalyticsView,
  })),
);
const TaskStatusBoard = lazy(() =>
  import("./charts/task-status-board").then((m) => ({
    default: m.TaskStatusBoard,
  })),
);

/** The two project dashboard slots declared beside the ordinary list. */
export type DashboardView = "overview" | "analytics";

/** Cover image (first attached image) per project id — keyed lookup for the gallery/overview cards. */
type CoverImages = ProjectImageSummaries;

const NO_PROJECT_IDS: string[] = [];
const NO_PROJECTS: ProjectOut[] = [];
const NO_KINDS: string[] = [];
const NO_LOCATIONS: string[] = [];
const NO_YEARS: string[] = [];

const route = getRouteApi("/_authenticated/projects/");

export function ProjectsDashboard({ view }: { view: DashboardView }) {
  return <MainDashboard view={view} />;
}

function DashboardToolbar({ filterControl }: { filterControl: ReactNode }) {
  return (
    <Row justify="end" align="center" wrap gap="sm">
      {filterControl}
    </Row>
  );
}

/**
 * `dashboardSummary` is fetched for both of these views — it's the
 * bounded, cheap Overview read (summary counts, filtered project list w/
 * rollups, task-status breakdown, upcoming tasks, Needs Attention, filter
 * options), and Overview reuses its `projects` list rather than issuing
 * their own query. Only `portfolioAnalytics` (chart aggregates) and the
 * Data's three lists issue their own paginated server reads. The dashboard
 * summary is never used as a browser-side membership oracle for them.
 */
const dashboardSavedViewFilters = (filters: Filters) => [
  ...(filters.statuses.size > 0
    ? [{ id: "status", value: [...filters.statuses] }]
    : []),
  ...(filters.kinds.size > 0
    ? [{ id: "kind", value: [...filters.kinds] }]
    : []),
  ...(filters.locations.size > 0
    ? [{ id: "locations", value: [...filters.locations] }]
    : []),
  ...(filters.dateRange ? [{ id: "dateRange", value: filters.dateRange }] : []),
  ...(filters.completionYear
    ? [{ id: "completionYear", value: filters.completionYear }]
    : []),
];

function DashboardContent({
  view,
  data,
  coverImages,
  analyticsData,
  analyticsLoading,
  analyticsError,
  retryAnalytics,
}: {
  view: DashboardView;
  data: ProjectDashboardSummaryOut;
  coverImages: CoverImages | undefined;
  analyticsData: ProjectPortfolioAnalyticsViewProps["data"] | undefined;
  analyticsLoading: boolean;
  analyticsError: unknown;
  retryAnalytics: () => void;
}) {
  if (view === "overview") {
    return <OverviewView data={data} coverImages={coverImages} />;
  }
  if (view === "analytics") {
    return (
      <AnalyticsView
        data={analyticsData}
        isLoading={analyticsLoading}
        error={analyticsError}
        onRetry={retryAnalytics}
      />
    );
  }
  return (
    <AnalyticsView
      data={analyticsData}
      isLoading={analyticsLoading}
      error={analyticsError}
      onRetry={retryAnalytics}
    />
  );
}

function MainDashboard({ view }: { view: DashboardView }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  // Keyed on the primitive values so a fresh object per parse doesn't rebuild
  // the Sets — and every downstream memo keyed on `filters` — every render.
  const statusesKey = search.statuses;
  const kindsKey = search.kinds;
  const locationsKey = search.locations;
  const filters = useMemo<Filters>(
    () => filtersFromSearch(search),
    // oxlint-disable-next-line react/exhaustive-deps -- keyed on the primitive values above, not the search object, on purpose
    [statusesKey, kindsKey, locationsKey, search.date, search.completed],
  );

  const handleFiltersChange = (next: Filters) => {
    const nextSearch = filtersToSearch(next);
    navigate({
      // `filtersToSearch` types `statuses`/`kinds` generically as `string[]`
      // — `dashboard-filter-state.ts` treats `Filters` values generically
      // throughout, deliberately not coupled to the branded schema enums.
      search: (prev) => ({ ...prev, ...nextSearch }),
      replace: true,
    });
  };

  const savedViewFilters = useMemo(
    () => dashboardSavedViewFilters(filters),
    [filters],
  );
  const savedViews = (
    <SavedViewsMenu
      entity="project"
      columnFilters={savedViewFilters}
      sorting={[]}
      onApplyFilters={(viewFilters) => {
        handleFiltersChange(filtersFromSavedViewFilters(viewFilters));
      }}
      onApplySort={() => undefined}
    />
  );

  const scopeInput = useMemo(
    () => filtersToScopeInput(filters),
    // oxlint-disable-next-line react/exhaustive-deps -- keyed on the joined-string primitives, not the Set references
    [statusesKey, kindsKey, locationsKey, search.date, search.completed],
  );

  const dashboardQuery = useQuery({
    ...project.dashboardSummary.queryOptions(scopeInput),
  });

  // Chart aggregates are ONLY fetched once the Analytics tab is actually
  // selected — the whole point of splitting `project.dashboard` in two. Date
  // bounds now live in `scopeInput` itself (via `filtersToScopeInput`), so
  // there's no separate dateFrom/dateTo spread here anymore.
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

  if (dashboardQuery.isError && !dashboardQuery.data) {
    return (
      <ErrorDisplay
        error={dashboardQuery.error}
        title="the project dashboard"
        onRetry={() => void dashboardQuery.refetch()}
      />
    );
  }

  const data = dashboardQuery.data;

  // <DashboardFilters> is hoisted above the loading gate below — it reflects
  // URL state that's already known before the query resolves, so it
  // shouldn't pop in after the rest of the page. `filterOptions` falls back
  // to the stable empty arrays while `data` is still undefined.
  return (
    <Stack>
      {dashboardQuery.isError && data && (
        <ErrorDisplay
          error={dashboardQuery.error}
          title="the latest project dashboard"
          onRetry={() => void dashboardQuery.refetch()}
        />
      )}
      <DashboardToolbar
        filterControl={
          <DashboardFilters
            filters={filters}
            onFiltersChange={handleFiltersChange}
            availableKinds={data?.filterOptions.kinds ?? NO_KINDS}
            availableLocations={data?.filterOptions.locations ?? NO_LOCATIONS}
            availableYears={data?.filterOptions.years ?? NO_YEARS}
            availableCompletionYears={
              data?.filterOptions.completionYears ?? NO_YEARS
            }
            savedViews={savedViews}
          />
        }
      />

      <ActiveScopeSummary
        filters={filters}
        onClear={() => handleFiltersChange(defaultFilters)}
      />

      {dashboardQuery.isLoading || !data ? (
        <DashboardSkeleton />
      ) : (
        <DashboardContent
          view={view}
          data={data}
          coverImages={coverImages}
          analyticsData={analyticsQuery.data}
          analyticsLoading={analyticsQuery.isLoading}
          analyticsError={analyticsQuery.error}
          retryAnalytics={() => void analyticsQuery.refetch()}
        />
      )}
    </Stack>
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
          data.summary.committedSpend > 0
            ? `+${formatCurrency(data.summary.committedSpend)} committed`
            : undefined,
      },
      {
        // `estimateTotal` is null when NOTHING in scope has a `costEstimate`
        // (nullable end-to-end — see dashboard-summary.ts) — "—", not "$0",
        // for the same reason a per-project budget never shows a $0
        // estimate it doesn't have. A PARTIAL population still sums (real
        // money from the projects that DO have one) but discloses which
        // slice of the portfolio that is, rather than presenting it as a
        // complete total.
        label: "Estimate",
        value:
          data.summary.estimateTotal != null
            ? formatCurrency(data.summary.estimateTotal)
            : "—",
        money: true,
        context:
          data.summary.estimateCoverage.projectsWithEstimate <
          data.summary.estimateCoverage.projectsInScope
            ? `across ${data.summary.estimateCoverage.projectsWithEstimate} of ${data.summary.estimateCoverage.projectsInScope} projects`
            : undefined,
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
    <Stack className="pt-4">
      <NeedsAttention
        items={data.attention}
        incompleteCount={data.attentionIncompleteProjectIds.length}
      />

      <NextWork tasks={data.nextTasks} />

      <KeyNumbers
        layout="strip"
        label="Portfolio summary"
        items={summaryItems}
      />

      {/* "Projects", not "Active projects" — the summary tile above already
          says that; identical text on both would be a strict-mode-locator
          collision in e2e tests and a redundant label for a real reader. */}
      <Section headingAs="h2" title="Projects">
        <ProjectCards projects={data.projects} coverImages={coverImages} />
        {data.completedCount > 0 && (
          <Link
            to="/projects"
            search={{ view: "table", statuses: "done" }}
            className="text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            {countLabel(data.completedCount, "completed project")} — view
            completed →
          </Link>
        )}
      </Section>

      <Section
        headingAs="h2"
        title="Task status"
        caption="Projects with the most open work first"
      >
        <Suspense fallback={<Skeleton className="h-48 w-full" />}>
          <TaskStatusBoard
            breakdown={data.taskStatusByProject}
            projects={data.projects}
          />
        </Suspense>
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
  if (tasks.length === 0) return null;

  return (
    <Section
      headingAs="h2"
      title="Next work"
      caption="Upcoming actionable tasks across your projects"
    >
      <Stack gap="xs">
        {tasks.map((task) => {
          const effectiveTaskProjectId = fieldValueOf(task.fields.projectId);
          return (
            <Row key={task.id} align="center" gap="sm" className="text-sm">
              <StatusIcon status={task.status} />
              <Link
                to={entities.task.routes.detail}
                params={entityDetailParams(task.id)}
                className="truncate hover:underline"
              >
                {task.name}
              </Link>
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
      </Stack>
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
        icon={HammerIcon}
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

export function ProjectCard({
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
  // Compare against the subtree estimate to match the subtree spend scope. No
  // `?? project.costEstimate` fallback: the subtree estimate is seeded FROM
  // the project's own, so it is null only when the own estimate is too.
  const estimate = rollup?.subtree.costEstimate;
  const hasEstimate = estimate != null;
  const overBudget = estimate != null && spent != null && spent > estimate;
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
        <span className="inline-flex items-center gap-2">
          <StatusIcon status={project.status} />
          {PROJECT_STATUS_LABELS[project.status]}
        </span>
      }
      data-current={current || undefined}
      className={cn(
        "relative transition-colors hover:bg-muted/50",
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
        {effectiveProjectKind && (
          <Badge variant="secondary">{capitalize(effectiveProjectKind)}</Badge>
        )}
        {(effectiveProjectLocations ?? []).map((loc) => (
          <Badge
            key={loc}
            variant="outline"
            // Free-form location names — opt out of the mono-uppercase stamp.
            className="font-sans tracking-normal normal-case"
          >
            {loc}
          </Badge>
        ))}
        <FieldValueMark envelope={project.fields.rollup}>
          {hasEstimate && (
            <Badge variant="outline">
              <CurrencyDollarIcon className="size-3" />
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
              <CalendarIcon className="size-3" />
              <DateDisplay
                start={dateWindow.effectiveStart}
                end={dateWindow.effectiveEnd}
              />
            </Badge>
          )}
        </FieldValueMark>
      </Row>
    </Panel>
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
