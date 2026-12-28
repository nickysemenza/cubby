import { VISIBLE_RUN_PURPOSES } from "../../run-fields.js";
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
  detail: {
    defaultLens: "summary",
    lines: [
      { label: "Why", field: "whyLine" },
      { label: "What", field: "whatLine" },
      { label: "Outcome", field: "outcomeLine" },
    ],
    aiSummary: "aiSummary",
    side: { needs: "openItems" },
    // The side column's key facts.
    summary: [
      {
        kind: "fields",
        id: "started",
        title: "Started",
        fields: ["startedAt"],
      },
      {
        kind: "fields",
        id: "wall-time",
        title: "Wall time",
        fields: ["wallTime"],
      },
      {
        kind: "fields",
        id: "cost",
        title: "Cost",
        fields: ["chargedCost"],
      },
      {
        kind: "fields",
        id: "attempt",
        title: "Attempt",
        fields: ["attempt"],
      },
      {
        kind: "fields",
        id: "vendor-account",
        title: "Vendor account",
        fields: ["vendorAccountId"],
      },
      {
        kind: "fields",
        id: "member",
        title: "Member",
        fields: ["ledgerPartyId"],
      },
    ],

    activityRelations: [
      { relation: "purchases", dateField: "date" },
      { relation: "emails", dateField: "receivedAt" },
    ],
    omitRelations: {
      purchases:
        "The Changes slot's audit log lists every record the run wrote, purchases included; Purchase stores no run reference to filter by.",
    },
    hero: {
      breadcrumb: "vendorAccountId",
      // Run command verbs; the read's `availableCommands` says which apply.
      extraActions: ["retry", "resume", "restart", "pause"],
    },
    quickActions: ["retry", "resume", "restart", "pause"],
    sections: [
      {
        kind: "slot",
        id: "browser-repair",
        group: "standalone",
        title: "Browser repair",
        leadsRunConsole: true,
      },
      {
        kind: "slot",
        id: "diagnostics",
        group: "standalone",
        title: "Work",
      },
      // What the run did, newest state first.
      {
        kind: "slot",
        id: "import-controls",
        group: "standalone",
        title: "Run controls",
      },
      {
        kind: "slot",
        id: "live-progress",
        group: "standalone",
        title: "Processing",
      },
      {
        kind: "slot",
        id: "steps",
        group: "standalone",
        title: "What the run did",
      },
      {
        kind: "slot",
        id: "import-progress-live",
        group: "standalone",
        title: "Run progress",
      },
      {
        kind: "slot",
        id: "import-agent-live",
        group: "standalone",
        title: "Live agent",
      },
      {
        kind: "slot",
        id: "import-progress-stopped",
        group: "standalone",
        title: "Run progress",
      },
      {
        kind: "slot",
        id: "import-agent-stopped",
        group: "standalone",
        title: "Agent history",
      },
      {
        kind: "slot",
        id: "import-timeline",
        group: "standalone",
        title: "Durable transcript",
      },
      // Review tools: what the run produced for a member.
      {
        kind: "slot",
        id: "evaluations",
        group: "standalone",
        title: "Evaluation progress",
      },
      {
        kind: "slot",
        id: "photo-batch",
        group: "standalone",
        title: "Photos",
        leadsRunConsole: true,
      },
      {
        kind: "slot",
        id: "results",
        group: "standalone",
        title: "Results",
      },
      {
        kind: "slot",
        id: "decisions",
        group: "standalone",
        title: "Decisions",
      },
      {
        kind: "slot",
        id: "open-work",
        group: "standalone",
        title: "Open work",
      },
      {
        kind: "slot",
        id: "import-prepared-orders",
        group: "standalone",
        title: "Prepared orders",
      },
      {
        kind: "slot",
        id: "import-targets",
        group: "standalone",
        title: "Items and outcomes",
      },
      {
        kind: "slot",
        id: "import-purchases",
        group: "standalone",
        title: "Purchases changed",
      },
      {
        kind: "slot",
        id: "import-stats",
        group: "standalone",
        title: "Import counts",
      },
      {
        kind: "slot",
        id: "changes",
        title: "Changes",
      },
      {
        kind: "slot",
        id: "ai-usage",
        title: "AI usage",
      },
      {
        kind: "slot",
        id: "import-debug-log",
        title: "System and agent log",
      },
      // Raw record facts and runtime identity.
      {
        kind: "fields",
        id: "overview",
        title: "Record facts",
        fields: [
          "activityAt",
          "status",
          "displayStatus",
          "stateReason",
          "waitingOn",
          "stalled",
          "progressMeter",
          "chargedUnpricedCount",
          "purpose",
          "trigger",
          "routine",
          "vendorId",
          "actorName",
          "retiredAt",
          "retirementReason",
          "failureCode",
          "notes",
          "dispatchError",
          "coordinatorStartedAt",
          "auditedAt",
          "createdAt",
          "updatedAt",
        ],
      },
      {
        kind: "fields",
        id: "runtime",
        title: "Runtime",
        fields: [
          "coordinatorModel",
          "skillRevision",
          "runtimeRevision",
          "decisionRevision",
          "parentRunId",
          "predecessorRunId",
          "successorRunId",
          "cause",
        ],
      },
    ],
  },
  list: {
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
