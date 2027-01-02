import { getRouteApi } from "@tanstack/react-router";
import { lazy, Suspense, useMemo } from "react";

import { projectGraphFocusSchema } from "~/domains/project/ui/project-graph-search";
import { Page } from "~/entity/page/page";
import type { GraphFilters } from "~/ui/data-ink/dependency-graph-model";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/projects/graph");

const WorkDependencyGraph = lazy(() =>
  import("~/entity/graphs/work-dependency-graph").then((module) => ({
    default: module.WorkDependencyGraph,
  })),
);

export function ProjectGraphPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const filters = useMemo<GraphFilters>(
    () => ({
      focus: search.focus,
      workKind: search.workKind ?? "all",
      direction: search.direction ?? "all",
      grouped: search.grouped ?? true,
      location: search.graphLocation,
      groupByLocation: search.groupByLocation ?? false,
      hideCompleted: search.completed ?? true,
      hideUnconnected: false,
      reduceEdges: search.reduce ?? false,
    }),
    [
      search.focus,
      search.workKind,
      search.direction,
      search.grouped,
      search.graphLocation,
      search.groupByLocation,
      search.completed,
      search.reduce,
    ],
  );
  return (
    <Page
      variant="list"
      title="Projects & tasks graph"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="md">
        <Description>
          Dependency arrows point from blockers to blocked work. Dotted
          hierarchy connectors show projects and subtasks. Click a record to
          open it.
        </Description>
        <Suspense
          fallback={<LoadingLine align="center" label="Loading graph…" />}
        >
          <WorkDependencyGraph
            search={search.q ?? ""}
            onSearch={(q) =>
              void navigate({
                replace: true,
                search: (previous) => ({ ...previous, q: q || undefined }),
              })
            }
            projectId={search.projectId}
            filters={filters}
            onChange={(patch) => {
              const next = { ...filters, ...patch };
              void navigate({
                search: (previous) => ({
                  ...previous,
                  focus: projectGraphFocusSchema.parse(next.focus),
                  direction: next.direction,
                  grouped: next.grouped,
                  graphLocation: next.location,
                  groupByLocation: next.groupByLocation,
                  workKind: next.workKind,
                  completed: next.hideCompleted,
                  reduce: next.reduceEdges,
                }),
              });
            }}
            onScopeChange={(projectId) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  projectId,
                  focus: undefined,
                }),
              })
            }
          />
        </Suspense>
      </Stack>
    </Page>
  );
}
