import { projectFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/project";
import { taskFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/task";
import { createPaginatedResponseSchemaWithContext } from "@cubby/schemas/pagination";
import { projectResourceFeatureLabels } from "@cubby/schemas/product-category-relations";
import * as schemas from "@cubby/schemas/project";
import * as projectReport from "@cubby/schemas/project-report";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

// House-status projections trim the dashboard payload the way the slim
// projections trim list rows: the output parse drops the keys below (zod
// objects strip unknown keys), so a new field on the underlying schema flows
// through without an MCP-side edit.

/** Project row minus the notes, id arrays and timestamps an entity get returns in full. */
const houseStatusProject = projectFieldEnvelopeSchemas.detail.omit({
  notes: true,
  googleDriveFolderUrl: true,
  portfolioUrl: true,
  childProjectIds: true,
  blockedByIds: true,
  blockingIds: true,
  createdAt: true,
  updatedAt: true,
});

/** Enough to name and schedule an upcoming task; the blocking graph lives elsewhere. */
const houseStatusTask = taskFieldEnvelopeSchemas.detail
  .pick({
    id: true,
    name: true,
    status: true,
    projectName: true,
    subjectProductName: true,
    due: true,
  })
  .extend({
    fields: taskFieldEnvelopeSchemas.detail.shape.fields.pick({
      projectId: true,
      subjectProductId: true,
      trade: true,
    }),
  });

const projectDashboardRead = schemas.projectDashboardSummaryOut.extend({
  projects: z.array(projectFieldEnvelopeSchemas.detail),
  nextTasks: z.array(taskFieldEnvelopeSchemas.detail),
});

/** `dashboardSummary` minus `filterOptions` (UI select options only). */
const projectHouseStatusOut = projectDashboardRead
  .omit({
    filterOptions: true,
    projects: true,
    nextTasks: true,
  })
  .extend({
    projects: z.array(houseStatusProject),
    nextTasks: z.array(houseStatusTask),
  });

const costVsEstimateRow =
  schemas.projectPortfolioAnalyticsOut.shape.costVsEstimate.element.omit({
    isScopeRoot: true,
  });

/** One project's planned-vs-actual envelope from `portfolioAnalytics.costVsEstimate` (subtree totals). */
const projectBudgetRow = costVsEstimateRow.extend({
  estimate: costVsEstimateRow.shape.estimate.describe(
    "Budget in dollars: inclusive estimates once, plus extra sub-projects; null when unbudgeted",
  ),
  actual: costVsEstimateRow.shape.actual.describe(
    "Money already spent (subtree)",
  ),
  committed: costVsEstimateRow.shape.committed.describe(
    "Planned, not-yet-spent expenses (subtree)",
  ),
  projected: z.number().describe("Actual plus committed less credits"),
  remaining: z
    .number()
    .nullable()
    .describe(
      "Estimate less net projected spend, null with incomplete coverage",
    ),
  percentUsed: z
    .number()
    .nullable()
    .describe(
      "Whole percent of a fully priced, single-valued budget, otherwise null",
    ),
  overBudget: z
    .boolean()
    .describe(
      "True only when net projected spend exceeds the entire covered budget",
    ),
  estimateUpper: costVsEstimateRow.shape.estimateUpper.describe(
    "Top of the estimate range; null when none is recorded",
  ),
  credits: costVsEstimateRow.shape.credits.describe(
    "Refunds and price adjustments (subtree)",
  ),
  budgetBalance: costVsEstimateRow.shape.budgetBalance.describe(
    "estimate − projected, matching the project's own budget; null while coverage or pricing is incomplete",
  ),
  unpricedExpenseCount: costVsEstimateRow.shape.unpricedExpenseCount.describe(
    "Expenses with no recorded cost, in no figure here",
  ),
  rateEstimatedSpend: costVsEstimateRow.shape.rateEstimatedSpend.describe(
    "Net spend priced from an estimated exchange rate",
  ),
});

const projectBudgetOut = z.object({
  projects: z
    .array(projectBudgetRow)
    .describe(
      "Worst overrun first; projects with a null remaining balance (unbudgeted, incomplete estimate coverage, or unpriced expenses) last by descending projected spend",
    ),
  totals: z.object({
    estimate: z.number(),
    actual: z.number(),
    committed: z.number(),
    projected: z.number(),
    overBudgetCount: z.number().int(),
    missingEstimateCount: z.number().int(),
  }),
  plannedVsActualByMonth:
    schemas.projectPortfolioAnalyticsOut.shape.plannedVsActual,
});

export const projectContract = defineContract(
  "project",
  {
    dashboardSummary: query({
      nativeModels: { output: "json" },
      input: schemas.projectDashboardFiltersSchema,
      output: projectDashboardRead,
    }),
    tree: query({
      input: schemas.projectTreeInput,
      output: createPaginatedResponseSchemaWithContext(
        projectFieldEnvelopeSchemas.list,
        "project",
      ),
    }),
    getDependencyGraph: query({
      input: schemas.projectDependencyGraphInput,
      output: schemas.projectDependencyGraphSchema,
      cache: { tags: [["project", "dependencyGraph"]] },
    }),
    createFromTasks: mutation({
      note: "entity.create a project, then entity.bulkUpdate its tasks",
      command: { label: "Create project from tasks", confirmation: null },
      input: schemas.createProjectFromTasksInput,
      output: z.object({
        project: projectFieldEnvelopeSchemas.output,
        tasks: z.array(taskFieldEnvelopeSchemas.output),
      }),
      invalidates: ["taskProject"],
    }),
    toolSuggestions: query({
      exposure: "capability",
      description:
        "Inventoried Cubby tools to link to one exact project: tools purchased for the project at $100+ and trade-matched tools whose purchase history supports the project's task/expense trades; cheaper trade matches need at least two explicit prior project uses. A review queue only — it never links tools automatically.",
      input: schemas.projectResourceProjectInput,
      output: schemas.projectToolSuggestionsOut,
      cache: {
        tags: [
          ["project", "toolSuggestions"],
          ["project", "resource"],
        ],
      },
    }),
    // Agent-facing (MCP `project_overview`, `entity`).
    /** The dashboard summary scoped to live statuses unless a scope is given. */
    houseStatus: query({
      exposure: "capability",
      description:
        'What needs attention around the house, in one call: portfolio counts (active projects, open tasks, actual vs committed spend), the active projects with own + subtree rollups, a per-project task-status breakdown, the next upcoming tasks, and `attention[]` — overdue tasks, stalled projects, past-due planned expenses, missing budgets, unclassified expenses and blocked work, each with a severity, the entity it points at, and a link. Start here for "how are the projects going" / "what should I deal with", then drill in with entity_read.get(project) or list(task). Optional filters scope it to a status set, project kinds, locations or completion years (each with an `*Exclude` "is not" list that keeps projects with no value), a search term, or a date window (dateFrom/dateTo — a project matches when its startDate/endDate override overlaps the window OR it has a task or expense of its own inside it; only projects with no override and no dated content are dropped, counted in hiddenByDate.projects). statusScope defaults to the live statuses (planning/not_started/in_progress) so this payload does not balloon with completed history — pass statusScope explicitly (e.g. ["done"]) to include finished projects.',
      input: schemas.projectDashboardFiltersSchema,
      output: projectHouseStatusOut,
    }),
    /** Subtree budget vs actual + committed, worst overrun first. */
    budget: query({
      exposure: "capability",
      description:
        "Which projects are over budget: per project, the subtree budget estimate vs net projected spend, with remaining, percentUsed and an overBudget flag, worst overrun first (projects with a null remaining balance—unbudgeted, incomplete estimate coverage, or unpriced expenses—last by descending projected spend), plus portfolio totals and planned-vs-actual spend by month. Same optional scope filters as house_status, but statusScope defaults to no condition (all four statuses, including done) — a budget read silently omitting completed spend would be a bug. dateFrom/dateTo scope the whole query, not just the monthly series: while a window is set a project is kept when its startDate/endDate override overlaps it OR it owns a task or expense inside it.",
      input: schemas.projectDashboardFiltersSchema,
      output: projectBudgetOut,
    }),
    /** The report's ledger folds plus the saved outline and estimate. */
    projectReport: query({
      exposure: "capability",
      description:
        "One project's report over its whole subtree: net spend by month, by trade (with materials, services, tools, month and top vendor), the saved phase outline and hands-off estimate with their revisions, spend allocated to each phase by trade and date, and what hiring the work out would have cost against what was paid on the same trades. Planned spend is only in committed. Trades sum to net spend; phase figures are an allocation. Without saved drafts, outline, estimate and comparison are null.",
      input: projectReport.projectReportInput,
      output: projectReport.projectReportOut,
      cache: { tags: [["project"], ["expense"]] },
    }),
    projectReportPacket: query({
      exposure: "capability",
      description:
        "Everything needed to draft a project's phase outline or research its hands-off price, as one markdown document: instructions, the answer format, spend by trade and month, itemized expenses, tasks, notes and links. Read it before saveProjectReportDraft.",
      input: projectReport.projectReportInput,
      output: projectReport.projectReportPacketOut,
      cache: { tags: [["project"], ["expense"], ["task"]] },
    }),
    saveProjectReportDraft: mutation({
      exposure: "capability",
      description:
        "Save a project's phase outline or hands-off estimate as a new revision. Pass the current revision from projectReport as replacesRevision (null for the first); a stale one is refused. Send estimate lines at contractor prices without appliances or any total: Cubby computes totals and adds appliances from the ledger. undoProjectReportDraft restores the previous revision.",
      input: projectReport.saveProjectReportDraftInput,
      output: projectReport.projectReportDraftOut.extend({
        revision: z.number().int().positive(),
      }),
      invalidates: ["projectOnly"],
    }),
    undoProjectReportDraft: mutation({
      exposure: "capability",
      destructive: true,
      description:
        "Remove the current revision of a project's saved outline or estimate, restoring the one before it.",
      input: projectReport.undoProjectReportDraftInput,
      output: projectReport.projectReportDraftOut,
      invalidates: ["projectOnly"],
    }),
    /** Move a Product's recorded project uses onto another Product. */
    repointUses: mutation({
      exposure: "capability",
      description: `Move a Product's recorded project uses onto another Product, in one transaction — how to retire or split a Product that entity.delete refuses because it has project-use history: repoint the history onto the component or replacement that should carry it, then delete. Do NOT do this as entity.unlink plus entity.link — an unlink whose link is missed discards the project's tool history with nothing to flag it. Omit projectIds to move every live use. Projects that already record the destination keep their existing row and are reported as alreadyPresent, not as an error. The destination must be a live Product in a category that allows project resources (${projectResourceFeatureLabels}).`,
      input: schemas.repointProjectUsesInput,
      output: schemas.repointProjectUsesOut,
      invalidates: ["projectResource"],
    }),
  },
  { exposure: "view", mcpToolGroup: "entity" },
);
