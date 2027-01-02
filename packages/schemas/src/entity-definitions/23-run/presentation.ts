import { IMPORT_REPORT_RUN_PURPOSES } from "../../activity-fields.js";
import { VISIBLE_RUN_PURPOSES } from "../../run-fields.js";
import { ACTIVE_RUN_STATUSES } from "../../values/client-constants.js";
import { defineEntityPresentation } from "../definition.js";

export const runPresentation = defineEntityPresentation({
  titleField: "displayName",
  recordIconEntityField: "iconEntity",
  domain: "finance",
  description:
    "Runs: purchase-agent syncs, validations, enrichments, photo-inventory batches, Gmail searches and discovery, and grouped AI work.",
  emptyState: {
    title: "No runs yet",
    description:
      "Runs appear when a vendor account syncs, a purchase is validated or photos are uploaded for inventory.",
  },
  kind: { field: "purpose" },
  state: {
    field: "displayStatus",
    reason: "stateReason",
    wait: "waitingOn",
    stalled: "stalled",
    recentBy: "endedAt",
    recentDays: 7,
  },
  progress: { field: "progressMeter", note: "outcomeLine" },
  // "Started by" draws the member pill when present or actorName otherwise,
  // so ledgerPartyId and the ledger-party relation are owned by About too.
  sameOutput: [
    ["field:actorName", "field:ledgerPartyId", "relation:ledger-party"],
    // Web reads the audit log itself, for full differences and its filters;
    // the report states the same entries for clients without that list.
    ["view:run-audit-log", "report:run.changes"],
  ],
  sections: [
    {
      kind: "figures",
      id: "totals",
      title: "Totals",
      figures: [
        { title: "Records changed", show: "report:run.results", jump: "work" },
        { title: "Took", show: "field:wallTime" },
        { title: "AI cost", show: "field:chargedCost" },
      ],
    },
    {
      // Everything a person does with a run, for every kind of run: what needs
      // them, the current work, the outcome and what changed.
      kind: "custom",
      id: "work",
      title: "Work",
      weight: "answer",
      workflow: true,
      draws: [
        "report:run.open-work",
        "report:run.live-progress",
        "report:run.import-progress-live",
        "report:run.import-progress-stopped",
        "report:run.steps",
        "report:run.results",
        "report:run.import-stats",
        "report:run.import-purchases",
        "report:run.import-prepared-orders",
        "report:run.import-targets",
        "relation:source-images",
        "relation:purchases",
        "field:openItems",
        "field:failureCode",
        "field:dispatchError",
      ],
      reads: ["view:run-detail", "view:agent-stream"],
    },
    {
      // The Runs table scoped to this run, with its sorting and selection.
      kind: "custom",
      id: "children",
      title: "Child runs",
      weight: "answer",
      rows: 6,
      draws: ["relation:children"],
    },
    {
      // What a repair read before it changed anything.
      kind: "custom",
      id: "evidence",
      title: "Evidence",
      weight: "evidence",
      draws: ["view:repair-evidence"],
      selfReporting: true,
      reads: ["view:run-detail", "view:agent-stream"],
      when: { path: "purpose", op: "eq", value: "purchase_repair" },
    },
    {
      // A live page keeps the trace beside the current work instead.
      kind: "custom",
      id: "trace",
      title: "Agent trace",
      weight: "evidence",
      draws: ["view:agent-transcript"],
      selfReporting: false,
      reads: ["view:run-detail", "view:agent-stream"],
      when: {
        all: [
          { path: "status", op: "notIn", values: [...ACTIVE_RUN_STATUSES] },
          {
            path: "purpose",
            op: "in",
            values: [
              ...IMPORT_REPORT_RUN_PURPOSES,
              "purchase_repair",
              "photo_inventory",
              "agent_work",
            ],
          },
        ],
      },
    },
    {
      // Every kind of run records durable operations, with or without an
      // agent, so they have their own place however the page opened.
      kind: "report",
      id: "operations",
      title: "Durable operations history",
      weight: "evidence",
      report: "run.import-timeline",
      loadOnOpen: {
        reason: "Lists every operation the run recorded.",
        summary: ["wallTime"],
      },
    },
    {
      kind: "facts",
      id: "notes",
      title: "Notes",
      weight: "content",
      fields: ["notes"],
    },
    {
      kind: "facts",
      id: "about",
      title: "About this run",
      fields: [
        "workGoalLabel",
        "actorName",
        "startedAt",
        "endedAt",
        "trigger",
        "vendorId",
        "purchaseId",
      ],
    },
    {
      kind: "facts",
      id: "lineage",
      title: "Lineage",
      fields: [
        "attempt",
        "parentRunId",
        "predecessorRunId",
        "successorRunId",
        "retiredAt",
        "retirementReason",
      ],
    },
    {
      // Field differences for every record the run wrote.
      kind: "custom",
      id: "changes",
      title: "Changes",
      weight: "evidence",
      tab: "always",
      draws: ["view:run-audit-log"],
    },
    {
      // Machinery: how the run executed, what it spent and its raw log.
      kind: "custom",
      id: "telemetry",
      title: "Telemetry",
      weight: "evidence",
      tab: "always",
      loadOnOpen: {
        reason:
          "Diagnostics, AI usage and the debug log grow with every step and call.",
      },
      draws: [
        "report:run.diagnostics",
        "report:run.ai-usage",
        "report:run.import-debug-log",
        "relation:image-jobs",
        "field:activityAt",
        "field:status",
        "field:chargedUnpricedCount",
        "field:routine",
        "field:coordinatorStartedAt",
        "field:auditedAt",
        "field:coordinatorModel",
        "field:skillRevision",
        "field:runtimeRevision",
        "field:decisionRevision",
        "field:cause",
      ],
      reads: ["view:run-detail", "view:agent-stream"],
    },
  ],
  detail: {
    lines: [
      { label: "Why", field: "whyLine" },
      { label: "What", field: "whatLine" },
      { label: "Outcome", field: "outcomeLine" },
    ],
    aiSummary: "aiSummary",
    activityRelations: [
      { relation: "purchases", dateField: "date" },
      { relation: "emails", dateField: "receivedAt" },
    ],
    hero: {
      breadcrumb: "vendorAccountId",
      // Run command verbs; the read's `availableCommands` says which apply.
      extraActions: ["retry", "resume", "restart", "pause"],
    },
    quickActions: ["retry", "resume", "restart", "pause"],
  },
  list: {
    embeddedColumns: [
      "displayStatus",
      "vendorId",
      "outcomeLine",
      "startedAt",
      "chargedCost",
    ],
    layoutRevision: 2,
    // Run command verbs; each row's `availableCommands` says which apply.
    extraActions: ["pause", "resume", "retry", "restart"],
    quickActions: ["retry", "resume"],
    titleSubtitle: true,
    rail: [{ field: "startedAt" }, { field: "chargedCost" }],
    // Display images borrow from the vendor; they load as list media.
    // Automatic children of one kind fold into a batch row; member-started
    // and needs-you children always list on their own.
    tree: {
      toggle: true,
      defaultNested: true,
      batch: {
        by: "purpose",
        when: [
          {
            id: "trigger",
            value: ["scheduled", "discovery", "backfill", "ephemeral"],
          },
          // `isMemberStartedRun`: a member request, or a foreground or
          // manual trigger, which the trigger list already leaves out.
          { id: "cause", value: ["__not__:member_request"] },
        ],
      },
    },
    savedViews: [
      {
        id: "failures",
        label: "Failures",
        description: "Failed runs and dispatch failures",
        filters: [{ id: "status", value: ["failed", "dispatch_failed"] }],
      },
      {
        id: "imports",
        label: "Imports",
        description:
          "Account syncs, Email imports, validations, enrichments, photo batches, Gmail searches and inbox scans",
        filters: [
          {
            id: "purpose",
            value: [
              "account_sync",
              "mail_import",
              "purchase_validation",
              "product_enrichment",
              "photo_inventory",
              "purchase_repair",
              "mail_search",
              "mail_discovery",
            ],
          },
        ],
      },
      {
        id: "ai-work",
        label: "AI work",
        description:
          "Decision-model suggestion passes, hourly AI groups and background AI work",
        filters: [{ id: "purpose", value: ["ai_suggest", "background"] }],
      },
    ],
    // Ephemeral runs only group AI usage (thousands a day), routine kinds
    // are scheduler passes (`RUN_KINDS[*].routine`), and a routine run is a
    // scheduled pass that found nothing; a person opens the list for work
    // somebody started or that changed something. Clearing the filter
    // shows all three. The phase filter bounds Recently finished to
    // `state.recentDays`; Show older adds `older`.
    initialFilter: [
      { id: "phase", value: ["needs", "active", "finished"] },
      {
        id: "trigger",
        value: ["foreground", "discovery", "manual", "backfill", "scheduled"],
      },
      { id: "purpose", value: [...VISIBLE_RUN_PURPOSES] },
      { id: "routine", value: "false" },
    ],
  },
});
