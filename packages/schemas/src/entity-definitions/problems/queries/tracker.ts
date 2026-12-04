import {
  defineProblem,
  type ProblemQuery,
} from "@cubby/schemas/entity-definitions/problems/problem-query";

/**
 * Derived tracker diagnostic whose result grain is per-edge date drift.
 * Entity-grain tracker attention lives on `/projects` and the entity lists.
 */
export const trackerProblemQueries = [
  defineProblem({
    key: "projectsWithDateDrift",
    problemClass: "defect",
    executionLane: "tracker",
    freshness: { kind: "live" },
    continuation: {
      kind: "none",
      reason: "One project can emit separate start and end date violations.",
    },
    title: "Projects with date-window drift",
    description:
      "Manual date overrides that hide derived task or expense work windows.",
    emptyMessage: "No project date override hides derived work.",
    source: {
      kind: "derived",
      diagnostic: "project-date-window-drift",
      grain: "edge",
      inputs: [{ entity: "project", filters: [] }],
      operations: [
        { label: "Fold task and expense dates through live sub-projects" },
        { label: "Keep each too-narrow start or end override" },
      ],
    },
  }),
] as const satisfies readonly ProblemQuery[];
