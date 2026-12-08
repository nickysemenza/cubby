import { projectShortcode, taskShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useMemo } from "react";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";
import type { GraphFilters } from "~/ui/data-ink/dependency-graph-model";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

const WorkDependencyGraph = lazy(() =>
  import("~/entity/graphs/work-dependency-graph").then((module) => ({
    default: module.WorkDependencyGraph,
  })),
);

const focusSchema = z.union([projectShortcode, taskShortcode]).optional();
const searchSchema = z.object({
  projectId: projectShortcode.optional().catch(undefined),
  focus: focusSchema.catch(undefined),
  direction: z
    .enum(["all", "upstream", "downstream"])
    .optional()
    .catch(undefined),
  workKind: z.enum(["all", "project", "task"]).optional().catch(undefined),
  graphLocation: z.string().optional().catch(undefined),
  groupByLocation: z.boolean().optional().catch(undefined),
  grouped: z.boolean().optional().catch(undefined),
  completed: z.boolean().optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  reduce: z.boolean().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/projects/graph")({
  validateSearch: searchSchema,
  component: ProjectGraphRoute,
  head: () => ({ meta: [{ title: pageTitle("Projects & tasks graph") }] }),
});

function ProjectGraphRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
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
        <Suspense fallback={<p>Loading graph…</p>}>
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
                  focus: focusSchema.parse(next.focus),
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
