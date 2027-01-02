import { fkEdge } from "./edges";
import { attachedImageInputs } from "./image-description-inputs";
import { hiddenField, readField, timestampField } from "./field-policy";
import { withQuiet } from "./select-control-options.js";
import type { ColorToken, EnumIcon } from "@cubby/schemas/values/enum-palette";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import { workGoalId } from "@cubby/schemas/values/work-goals";
import type { RecordStage as KernelStage } from "../field-provenance";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  ledgerPartyShortcode,
  purchaseShortcode,
  runShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import {
  RUN_KINDS,
  RUN_PURPOSE_LABEL,
  runAiSummary,
  runCause,
  runDisplayStatus,
  runPurpose,
  runRetirementReason,
  runStatus,
  runStatusLabel,
  runTrigger,
} from "../run-fields.js";
import { runCommand, runCommandRefusals } from "../run-commands.js";
import { runWorkProgress } from "../run-work-progress.js";
import { progressValueSchema } from "../progress.js";
import { runWaitingOn } from "../run-waiting-on.js";
import { mailRunOutcomeCounts } from "../email-fields.js";
import type { EntityPhase } from "./definition/primitives.js";
import { defineEntity } from "./definition.js";
import { runFilters } from "./23-run/filters.js";
import { runPresentation } from "./23-run/presentation.js";
import { displayItem, displayItemsField, labelField } from "./label-field.js";

const RUN_PURPOSE_GLYPH = {
  shop_sync: "purchases",
  account_sync: "key",
  mail_import: "emailImport",
  purchase_validation: "verified",
  product_enrichment: "item",
  agent_work: "agent",
  member_session: "person",
  photo_inventory: "camera",
  purchase_repair: "repair",
  ai_suggest: "ai",
  ai_refresh: "refresh",
  background: "settings",
  file_import: "fileImport",
  mail_search: "search",
  mail_discovery: "discovery",
  mail_reclassify: "filter",
  connection_discovery: "link",
  maintenance: "maintenance",
  derived_refresh: "sync",
  sweep: "sweep",
} satisfies Record<z.infer<typeof runPurpose>, EnumIcon>;

const RUN_STATUS_OPTIONS = [
  {
    value: "running",
    label: runStatusLabel("running"),
    color: "info",
    phase: "active",
    stage: "working",
  },
  {
    value: "paused",
    label: runStatusLabel("paused"),
    color: "warning",
    phase: "active",
    stage: "waiting",
  },
  {
    value: "paused_auth",
    label: runStatusLabel("paused_auth"),
    color: "warning",
    phase: "needs",
    stage: "needs_you",
  },
  {
    value: "paused_offline",
    label: runStatusLabel("paused_offline"),
    color: "warning",
    phase: "active",
    stage: "waiting",
  },
  {
    value: "needs_review",
    label: runStatusLabel("needs_review"),
    color: "warning",
    phase: "needs",
    stage: "needs_you",
  },
  {
    value: "completed",
    label: runStatusLabel("completed"),
    color: "positive",
    phase: "finished",
    stage: "done",
  },
  {
    value: "cancelled",
    label: runStatusLabel("cancelled"),
    color: "neutral-status",
    phase: "finished",
    stage: "ended",
  },
  {
    value: "failed",
    label: runStatusLabel("failed"),
    color: "destructive",
    phase: "needs",
    stage: "stuck",
  },
  {
    value: "dispatch_failed",
    label: runStatusLabel("dispatch_failed"),
    color: "destructive",
    phase: "needs",
    stage: "stuck",
  },
] satisfies {
  value: z.infer<typeof runStatus>;
  label: string;
  color: ColorToken;
  phase: EntityPhase;
  stage: KernelStage;
}[];
const quietRunStatusOptions = withQuiet(RUN_STATUS_OPTIONS, "completed");

/** Target-result verification applies only to completed, unretired Runs. */
const completedUnretiredRun = {
  status: "completed",
  retiredAt: null,
} as const;

export default defineEntity(
  {
    key: "run",
    edges: [
      fkEdge({
        column: "ShopSyncWindowReceipt.runId",
        from: "row:ShopSyncWindowReceipt",
        ownership: {
          kind: "excluded",
          reason: "Historical sync window attribution.",
        },
        toEnd: {
          role: "history",
          label: "Shop sync windows",
          description: "Windows completed by this Run.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Coverage survives retirement of the sync Run.",
          },
        },
      }),
      fkEdge({
        column: "BrowserAgentCommand.runId",
        from: "row:BrowserAgentCommand",
        ownership: {
          kind: "excluded",
          reason: "Run-owned durable browser command execution state.",
        },
        toEnd: {
          role: "history",
          label: "browser agent commands",
          description: "Browser observations leased by this Run.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Commands cancel when a Run ends and cascade on hard delete.",
          },
        },
      }),
      fkEdge({
        column: "BrowserRepairProposal.runId",
        from: "row:BrowserRepairProposal",
        ownership: {
          kind: "excluded",
          reason: "Run-owned purchase repair proposal record.",
        },
        toEnd: {
          role: "history",
          label: "browser repair proposals",
          description: "Repair proposals produced by this Run.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Proposals expire when a Run ends and cascade on hard delete.",
          },
        },
      }),
      fkEdge({
        column: "ParcelSyncReceipt.runId",
        from: "row:ParcelSyncReceipt",
        ownership: {
          kind: "excluded",
          reason: "Historical Parcel sync attribution.",
        },
        toEnd: {
          role: "history",
          label: "Parcel syncs",
          description: "Parcel syncs completed by this Run.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "A sync receipt survives retirement of the Run.",
          },
        },
      }),
      fkEdge({
        column: "PhotoInventoryEvidence.runId",
        from: "row:PhotoInventoryEvidence",
        ownership: {
          kind: "excluded",
          reason: "Immutable workflow evidence retains its source references.",
        },
        fromEnd: {
          role: "reference",
          label: "source",
          description:
            "The Run that requested the immutable photo observation.",
        },
        toEnd: {
          role: "history",
          label: "evidence",
          description:
            "The Run that requested the immutable photo observation.",
        },
      }),
      fkEdge({
        column: "MailHandlingReceipt.runId",
        from: "row:MailHandlingReceipt",
        ownership: {
          kind: "excluded",
          reason: "Immutable workflow evidence retains its source references.",
        },
        fromEnd: {
          role: "reference",
          label: "source",
          description: "The Run that retains the mail handling receipt.",
        },
        toEnd: {
          role: "history",
          label: "evidence",
          description: "The Run that retains the mail handling receipt.",
        },
      }),
      fkEdge({
        column: "MailboxMessage.discoveryRunId",
        from: "row:MailboxMessage",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "discovered mailbox messages",
          description:
            "Canonical mailbox message identities discovered by this Run.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Discovery membership clears discoveryRunId via ON DELETE SET NULL if a Run is hard-deleted.",
          },
        },
      }),

      fkEdge({
        column: "Run.parentRunId",
        from: "run",
        toEnd: {
          role: "history",
          label: "child runs",
          description:
            "Work caused by this Run, distinct from its retry attempts.",
        },
      }),
      fkEdge({
        column: "Email.runId",
        from: "email",
        toEnd: {
          role: "association",
          label: "mail research assignments",
          description:
            "The durable researcher currently processing a retained mailbox message.",
        },
      }),
      fkEdge({
        column: "ImageProcessingJob.runId",
        from: "imageJob",
        toEnd: {
          role: "history",
          label: "image processing jobs",
          description:
            "An Image job requested by this run. The FK is NO ACTION; the one Run hard delete (routine-run pruning) skips runs with jobs.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Append-only provenance: a job keeps naming the run that scheduled it.",
          },
        },
      }),
      fkEdge({
        column: "SourceOrderObservation.runId",
        from: "row:SourceOrderObservation",
        ownership: {
          kind: "excluded",
          reason: "Immutable source extraction history.",
        },
        toEnd: {
          role: "history",
          label: "source order observations",
          description:
            "The Run that captured an immutable source order extraction.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Immutable observation history retains its original subject UUID through deletion and merge.",
          },
        },
      }),
      fkEdge({
        column: "EmailCandidateObservation.runId",
        from: "row:EmailCandidateObservation",
        ownership: {
          kind: "excluded",
          reason: "Immutable Email candidate history.",
        },
        toEnd: {
          role: "history",
          label: "Email candidate observations",
          description:
            "The original Run that produced this immutable Email evidence.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Immutable observation history retains its original subject UUID through deletion and merge.",
          },
        },
      }),
      fkEdge({
        column: "EmailClassificationObservation.runId",
        from: "row:EmailClassificationObservation",
        ownership: {
          kind: "excluded",
          reason: "Immutable Email classification history.",
        },
        toEnd: {
          role: "history",
          label: "Email classification observations",
          description:
            "The original Run that produced this immutable Email evidence.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Immutable observation history retains its original subject UUID through deletion and merge.",
          },
        },
      }),
      fkEdge({
        column: "EmailRetrievalFailure.runId",
        from: "row:EmailRetrievalFailure",
        ownership: {
          kind: "excluded",
          reason: "Immutable Email retrieval history.",
        },
        toEnd: {
          role: "history",
          label: "Email retrieval failures",
          description:
            "The original Run that produced this immutable Email evidence.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Immutable observation history retains its original subject UUID through deletion and merge.",
          },
        },
      }),
      fkEdge({
        column: "PhotoRunImage.runId",
        from: "row:PhotoRunImage",
        ownership: { kind: "column", column: "PhotoRunImage.runId" },
        toEnd: {
          role: "owned-child",
          label: "photo work",
          description:
            "The picker and processing membership owned by this Run.",
        },
      }),
      fkEdge({
        column: "AuditLog.runId",
        from: "row:AuditLog",
        ownership: { kind: "excluded", reason: "History attribution." },
        toEnd: {
          role: "history",
          label: "audit entries",
          description: "An audit entry written as part of this run.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Append-only provenance: an audit entry keeps naming the run it belonged to.",
          },
        },
      }),
      fkEdge({
        column: "AiUsage.runId",
        from: "row:AiUsage",
        ownership: { kind: "excluded", reason: "Telemetry attribution." },
        toEnd: {
          role: "history",
          label: "AI usage",
          description: "One model call made as part of this run.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Append-only provenance: a usage row keeps naming the run it was billed to.",
          },
        },
      }),
      fkEdge({
        column: "RunPushRegistration.runId",
        from: "row:RunPushRegistration",
        ownership: {
          kind: "excluded",
          reason:
            "Push delivery state for a device's Run registration, not a relationship.",
        },
        toEnd: {
          role: "owned-child",
          label: "push registrations",
          description:
            "A device's Live Activity or notification push registration for this Run; deleting the Run removes it.",
        },
      }),
      fkEdge({
        column: "Purchase.runId",
        from: "purchase",
        toEnd: {
          role: "history",
          label: "purchases",
          description: "A purchase this run imported or validated.",
        },
      }),
      fkEdge({
        column: "Run.predecessorRunId",
        from: "run",
        toEnd: {
          role: "history",
          label: "successor runs",
          description: "A later run that continued from this one.",
        },
      }),
      fkEdge({
        column: "RunStep.runId",
        from: "row:RunStep",
        ownership: { kind: "column", column: "RunStep.runId" },
        toEnd: {
          role: "owned-child",
          label: "steps",
          description:
            "One ordered step of this step-ledger Run (a backlog or a Suggestion family); deleting the Run removes it.",
        },
      }),
      fkEdge({
        column: "RunOperation.runId",
        from: "row:RunOperation",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "owned-child",
          label: "operations",
          description: "One idempotent operation this run executed.",
        },
      }),
      fkEdge({
        column: "RunControlEvent.runId",
        from: "row:RunControlEvent",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "owned-child",
          label: "control events",
          description:
            "A prompt, pause, resume, or other control-plane event for this run.",
        },
      }),
      fkEdge({
        column: "ImportPreparedOrder.runId",
        from: "row:ImportPreparedOrder",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "owned-child",
          label: "prepared orders",
          description:
            "Immutable prepared order evidence captured by this run.",
        },
      }),
      fkEdge({
        column: "PhotoGroupProposal.runId",
        from: "row:PhotoGroupProposal",
        ownership: { kind: "column", column: "PhotoGroupProposal.runId" },
        toEnd: {
          role: "owned-child",
          label: "photo group proposals",
          description:
            "A proposed item grouping of this photo-inventory run's images.",
        },
      }),
      fkEdge({
        column: "ImportSourceClaim.firstRunId",
        from: "row:ImportSourceClaim",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "source claims (first seen)",
          description: "An idempotent source claim first captured by this run.",
        },
      }),
      fkEdge({
        column: "ImportSourceClaim.lastRunId",
        from: "row:ImportSourceClaim",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "source claims (last seen)",
          description:
            "An idempotent source claim most recently confirmed by this run.",
        },
      }),
    ],
    presentation: runPresentation,
    model: {
      hierarchy: { parentField: "parentRunId", maxDepth: 100 },
      fields: [
        readField("whyLine", displayItem.nullable().default(null), {
          label: "Why",
          provenance: ["Cause", "Parent Run", "Retry of", "Input scope"],
          explanation: {
            ruleId: "run.why",
            description:
              "Why the Run exists: who started it (You when that is the reader), the Run or import it followed, the Run that found its source, its retry predecessor, or its schedule. Runs whose cause was never recorded show Cause not recorded.",
          },
          display: {
            mobile: { slot: "subtitle", priority: 10 },
            listOrder: 3,
            priority: "essential",
            labelPath: "whyLine.title",
            detailLabelPath: "whyLine.title",
          },
        }),
        readField("workProgress", runWorkProgress.nullable().default(null), {
          provenance: "Recorded work samples and step counters",
          label: "Work",
          display: {
            columnGroup: "Results",
            detail: false,
            listHidden: true,
            labelPath: "workProgress.current.label",
          },
          nullable: false,
        }),
        readField(
          "progressMeter",
          progressValueSchema.nullable().default(null),
          {
            label: "Progress",
            provenance: [
              "Recorded work samples and step counters",
              "Email outcomes",
            ],
            explanation: {
              ruleId: "run.progress",
              description:
                "Counts of the Run's work unit: every recorded work phase when they share a unit, else the current phase; a Mail import without work samples counts its Emails by outcome. Remaining items are active while the Run runs, failed once it failed, and queued otherwise.",
            },
            display: {
              columnGroup: "Results",
              listHidden: true,
              priority: "essential",
              // Native, which draws no meter yet, prints the current phase's label.
              labelPath: "workProgress.current.label",
              renderer: { list: "progress" },
            },
            nullable: false,
          },
        ),
        {
          ...labelField("whatLine", "Run kind and input scope"),
          label: "What",
          display: { list: false },
        },
        hiddenField("workGoal", workGoalId.nullable().default(null), {
          kind: "text",
          label: "Goal",
          provenance: ["Purpose", "Input scope"],
          explanation: {
            ruleId: "run.work-goal",
            description:
              "The household goal this Run serves, or System upkeep when it serves no household goal directly.",
          },
        }),
        {
          ...labelField("workGoalLabel", "Run goal"),
          label: "Goal",
          display: {
            preview: true,
            mobile: { slot: "subtitle", priority: 5 },
            listHidden: true,
          },
        },
        {
          ...labelField("outcomeLine", "Recorded counts and end state"),
          label: "Outcome",
          display: {
            preview: true,
            mobile: { slot: "subtitle", priority: 20 },
            listHidden: true,
          },
        },
        {
          ...labelField("stateReason", "Status, failure and current work"),
          display: { listHidden: true },
        },
        {
          ...displayItemsField("openItems", "Review stops, failures and waits"),
          label: "Review, failures and waits",
          display: { list: false, itemsPath: "openItems" },
        },
        readField("aiSummary", runAiSummary.nullable().default(null), {
          label: "AI-written summary",
          provenance: "The AI summary written when the Run ended",
          explanation: {
            ruleId: "run.ai-summary",
            description:
              "Written once by the fast AI tier after the Run reaches its end state: what it did and what is left for a member. A restarted Run gets a new summary only after it ends again.",
          },
          display: {
            list: false,
            labelPath: "aiSummary.text",
            detailLabelPath: "aiSummary.text",
          },
        }),
        hiddenField("iconEntity", z.string()),
        hiddenField("displayName", z.string().min(1)),
        readField("status", runStatus, {
          column: {
            defaultValue: "running",
            specialized: "enum:status",
          },
          control: {
            options: quietRunStatusOptions,
          },
          display: {
            columnGroup: "Execution",
            width: "sm",
            listHidden: true,
            priority: "optional",
            optionRole: "status",
            optionColor: "neutral-status",
          },
        }),
        readField("displayStatus", runDisplayStatus, {
          label: "State",
          provenance: ["Status", "Retry successor", "AI funding wait"],
          explanation: {
            ruleId: "run.display-status",
            description:
              "The stored status, except that a Run stopped for review or failed whose open work was carried into a retry reads Retried, and a Run stopped by its AI funding window reads Waiting for AI funding.",
          },
          control: {
            options: [
              ...quietRunStatusOptions,
              {
                value: "retried",
                label: runStatusLabel("retried"),
                color: "neutral-status",
                phase: "finished",
                stage: "ended",
              },
              {
                value: "waiting_for_funding",
                label: "Paused: waiting for AI funding",
                color: "warning",
                phase: "needs",
                stage: "waiting",
              },
            ],
          },
          display: {
            preview: true,
            columnGroup: "Execution",
            listOrder: 1,
            priority: "essential",
            renderer: { list: "state" },
            optionRole: "status",
            optionColor: "neutral-status",
          },
        }),
        readField("activityAt", z.iso.datetime().nullable().default(null), {
          provenance: "Latest progress, step update, or heartbeat",
          label: "Activity",
          display: { columnGroup: "Execution", listOrder: 4 },
          nullable: false,
        }),
        readField("waitingOn", runWaitingOn.nullable().default(null), {
          provenance: [
            "The Run's kernel claims",
            "Queue claim order",
            "Recent completions of the same kind",
            "AI funding window",
          ],
          explanation: {
            ruleId: "run.waiting-on",
            description:
              "The Run’s main kernel wait, its position among due Passes, and an estimate from recent Pass page durations or the wait deadline.",
          },
          display: {
            mobile: { slot: "meta", priority: 30 },
            columnGroup: "Execution",
            listHidden: true,
            labelPath: "waitingOn.label",
            detailLabelPath: "waitingOn.label",
          },
        }),
        readField("stalled", z.boolean().default(false), {
          provenance: "Latest kernel claim or completion",
          explanation: {
            ruleId: "run.stalled",
            description:
              "Unfinished Passes exceed their progress window, or a requested Ask requires attention.",
          },
          display: { columnGroup: "Execution", width: "sm", listHidden: true },
        }),
        readField("chargedCost", z.number().default(0), {
          display: {
            preview: true,
            columnLabel: "AI cost",
            listOrder: 5,
            priority: "optional",
            width: "sm",
            format: "currency",
            labelPath: "chargedCostLabel",
            detailLabelPath: "chargedCostLabel",
            cell: { kind: "money" },
            renderer: { detail: "run-ai-cost" },
          },
          provenance: "Run AI usage",
        }),
        labelField("chargedCostLabel", "Run AI usage"),
        readField(
          "chargedUnpricedCount",
          z.number().int().nonnegative().default(0),
          {
            label: "Unpriced AI calls",
            display: { list: false, format: "count" },
            provenance: "Run AI usage",
          },
        ),
        hiddenField(
          "outcomeCounts",
          mailRunOutcomeCounts.nullable().default(null),
          {
            label: "Email outcomes",
            provenance: "The newest outcome of each admitted Email",
            explanation: {
              ruleId: "run.outcome-counts",
              description:
                "A Mail import counts each Email by its newest outcome in this Run: imported, linked, unrelated, or an unresolved gap by who settles it (waiting for Cubby, needs research by an agent, needs the member). Other Runs have none.",
            },
            nullable: false,
          },
        ),
        readField("purpose", runPurpose, {
          column: {
            defaultValue: "account_sync",
            specialized: "enum:purpose",
          },
          control: {
            options: runPurpose.options.map((value) => ({
              value,
              label: RUN_PURPOSE_LABEL[value],
              glyph: RUN_PURPOSE_GLYPH[value],
              description: RUN_KINDS[value].description,
              explanation: RUN_KINDS[value].explanation,
            })),
          },
          display: {
            columnGroup: "Execution",
            width: "sm",
            listHidden: true,
            priority: "optional",
            optionRole: "category",
            optionColor: "domain-finance",
          },
        }),
        readField("trigger", runTrigger, {
          label: "How it started",
          column: { specialized: "enum:trigger" },
          control: {
            options: [
              {
                value: "foreground",
                label: "Foreground",
                glyph: "app",
              },
              {
                value: "discovery",
                label: "Discovery",
                glyph: "discovery",
              },
              {
                value: "manual",
                label: "Manual",
                glyph: "manual",
              },
              {
                value: "backfill",
                label: "Backfill",
                glyph: "history",
              },
              {
                value: "scheduled",
                label: "Scheduled",
                glyph: "scheduled",
              },
              {
                value: "ephemeral",
                label: "Ephemeral",
                glyph: "automation",
              },
            ],
          },
          display: {
            columnGroup: "Execution",
            listHidden: true,
            priority: "optional",
            optionRole: "category",
            optionColor: "domain-finance",
          },
        }),
        readField("routine", z.boolean(), {
          column: { defaultValue: false },
          display: { list: false },
        }),
        readField("vendorAccountId", vendorAccountShortcode.nullable(), {
          column: true,
          reference: { entity: "vendorAccount" },
          display: {
            columnGroup: "Scope",
            columnLabel: "Account",
            listHidden: true,
            labelPath: "vendorAccountLabel",
          },
        }),
        readField("vendorId", vendorShortcode.nullable(), {
          column: true,
          reference: { entity: "vendor" },
          display: {
            preview: true,
            mobile: { slot: "meta", priority: 20 },
            columnGroup: "Scope",
            listOrder: 2,
            labelPath: "vendorName",
          },
        }),
        readField("ledgerPartyId", ledgerPartyShortcode.nullable(), {
          column: true,
          reference: { entity: "ledgerParty" },
          display: {
            columnGroup: "Scope",
            listHidden: true,
            labelPath: "ledgerPartyName",
          },
        }),
        readField("purchaseId", purchaseShortcode.nullable().default(null), {
          reference: { entity: "purchase" },
          display: {
            list: false,
            labelPath: "purchaseName",
            renderer: { detail: "run-purchase" },
          },
        }),
        labelField("purchaseName", "Run target purchase"),
        readField("actorName", z.string(), {
          label: "Started by",
          column: true,
          display: { list: false, renderer: { detail: "run-started-by" } },
        }),
        readField("startedAt", dateTime, {
          label: "Started",
          column: { defaultOverride: "now" },
          display: {
            preview: true,
            columnGroup: "Execution",
            listHidden: true,
            format: "timestamp",
          },
        }),
        readField("endedAt", dateTime.nullable(), {
          label: "Ended",
          column: true,
          display: {
            columnGroup: "Execution",
            listHidden: true,
            format: "timestamp",
          },
        }),
        readField("retiredAt", dateTime.nullable(), {
          column: true,
          display: { list: false, format: "timestamp" },
        }),
        readField("retirementReason", runRetirementReason.nullable(), {
          column: true,
          control: {
            options: [
              {
                value: "unrelated_source",
                label: "Unrelated source removed",
              },
              {
                value: "settled",
                label: "Settled; transcript destroyed",
              },
            ],
          },
          display: {
            list: false,
            optionRole: "category",
            optionColor: "domain-finance",
            optionGlyph: "handled",
          },
        }),
        readField("wallTime", z.string(), {
          display: { list: false, renderer: { detail: "run-wall-time" } },
          provenance: "Run start and end times",
          explanation: {
            ruleId: "import-run.wall-time",
            description:
              "Elapsed time from the run's start to its end. An active run is shown as in progress.",
            readPath: "wallTime",
            sourceDependencies: [
              { path: "startedAt", label: "Started at" },
              { path: "endedAt", label: "Ended at" },
            ],
          },
        }),
        readField("ordersSeen", z.number().int().nonnegative(), {
          column: { defaultValue: 0 },
          display: {
            columnGroup: "Results",
            detail: false,
            listHidden: true,
            priority: "optional",
            width: "sm",
          },
        }),
        readField("imported", z.number().int().nonnegative(), {
          column: { defaultValue: 0 },
          display: {
            columnGroup: "Results",
            detail: false,
            listHidden: true,
            priority: "optional",
            width: "sm",
          },
        }),
        readField("updated", z.number().int().nonnegative(), {
          column: { defaultValue: 0 },
          display: {
            columnGroup: "Results",
            detail: false,
            listHidden: true,
            priority: "optional",
            width: "sm",
          },
        }),
        readField("skipped", z.number().int().nonnegative(), {
          column: { defaultValue: 0 },
          display: {
            columnGroup: "Results",
            detail: false,
            listHidden: true,
            priority: "optional",
            width: "sm",
          },
        }),
        readField("failureCode", z.string().nullable(), {
          column: true,
          // A stored machine code (`job_failed`); the renderer reads it as words.
          display: { list: false, renderer: { detail: "run-failure-code" } },
        }),
        readField("notes", z.string().nullable(), {
          column: true,
          display: { list: false },
        }),
        // Null for a Run no agent coordinates. `Run_agent_model_check` requires
        // the rest to name theirs.
        readField("coordinatorModel", z.string().nullable(), {
          column: true,
          display: { list: false },
        }),
        readField("skillRevision", z.string(), {
          column: {
            defaultValue: "purchase-import@1",
          },
          display: { list: false },
        }),
        readField("runtimeRevision", z.string(), {
          column: {
            defaultValue: "pi-durable@1",
          },
          display: { list: false },
        }),
        readField("decisionRevision", z.number().int(), {
          column: { defaultValue: 1 },
          display: { list: false },
        }),
        readField("dispatchError", z.string().nullable(), {
          column: true,
          label: "Failure details",
          display: { list: false, renderer: { detail: "run-failure-details" } },
        }),
        readField("coordinatorStartedAt", dateTime.nullable(), {
          column: true,
          display: { list: false, format: "timestamp" },
        }),
        readField("auditedAt", dateTime.nullable(), {
          column: true,
          display: { list: false, format: "timestamp" },
        }),
        readField("predecessorRunId", runShortcode.nullable(), {
          label: "Retry of",
          reference: { entity: "run" },
          display: { list: false },
        }),
        readField("successorRunId", runShortcode.nullable().default(null), {
          label: "Retried as",
          reference: { entity: "run" },
          explanation: {
            ruleId: "run.successor",
            description:
              "The newest retry or restart whose Retry of names this Run.",
          },
          display: { list: false },
        }),
        hiddenField("availableCommands", z.array(runCommand).default([])),
        hiddenField(
          "commandRefusals",
          runCommandRefusals.nullable().default(null),
          {
            nullable: false,
          },
        ),
        readField("parentRunId", runShortcode.nullable(), {
          column: true,
          reference: { entity: "run" },
          display: { list: false },
        }),
        readField("cause", runCause.nullable(), {
          column: { specialized: "enum:cause" },
          display: {
            list: false,
            optionRole: "category",
            optionColor: "domain-finance",
            optionGlyph: "automation",
          },
          control: {
            options: runCause.options.map((value) => ({
              value,
              label: sentenceCase(value),
            })),
          },
        }),
        readField("attempt", z.number().int().positive().nullable(), {
          column: true,
          display: { list: false },
        }),
        readField("vendorAccountLabel", z.string().nullable(), {
          display: {},
        }),
        readField("vendorName", z.string().nullable()),
        readField("ledgerPartyName", z.string().nullable()),
        hiddenField("id", runShortcode, { kind: "identifier" }),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      ],
      derived: {
        stalled: { type: "boolean" },
        needsAttention: { type: "boolean" },
        displayStatus: { type: "enum", options: [...runDisplayStatus.options] },
      },
      sort: {
        fields: [
          "startedAt",
          "stalled",
          "endedAt",
          "status",
          "purpose",
          "ordersSeen",
          "imported",
        ],
      },
    },
    fields: {
      create: null,
      update: null,
    },
    // One durable attempt to discover, fetch, extract, write, and audit evidence.
    storage: {
      // The actor snapshot, the run's own lineage, dispatch fencing and the
      // history walk are operational state outside the model.
      columns: [
        {
          key: "actorUserId",
          kind: "text",
          notNull: true,
          type: { module: "@cubby/schemas/identifiers", export: "UserId" },
          reference: "user",
        },
        { key: "actorEmail", kind: "text", notNull: true },
        // Null when the actor has no member party (the system user).
        { key: "actorLedgerPartyShortcode", kind: "text" },
        { key: "actorLedgerPartyName", kind: "text" },
        { key: "actorLedgerPartyKind", kind: "text" },
        {
          key: "predecessorRunId",
          kind: "identifier",
          type: { module: "@cubby/schemas/identifiers", export: "RunId" },
        },
        // Stable queue generation; duplicate and late deliveries are fenced to it.
        { key: "dispatchEventId", kind: "text" },
        { key: "agentSessionId", kind: "text" },
        // Caller attribution for the work the run groups (see `ActorContext`).
        {
          key: "channel",
          kind: "text",
          notNull: true,
          type: { module: "@cubby/schemas/context", export: "AuditChannel" },
          defaultValue: "web",
        },
        // Deliberately not FKs: a run keeps naming
        // the client and install that started it after either is removed.
        { key: "oauthClientId", kind: "text" },
        {
          key: "deviceId",
          kind: "identifier",
          type: {
            module: "@cubby/schemas/identifiers",
            export: "DeviceInstallId",
          },
        },
        // Client-minted grouping key, e.g. one decision pass per page mount.
        { key: "clientKey", kind: "text" },
        // What the run was asked to do; the shape belongs to its purpose.
        {
          key: "input",
          kind: "json",
          type: { module: "@cubby/schemas/run-fields", export: "RunInput" },
        },
        {
          key: "liveProgress",
          kind: "json",
          type: {
            module: "@cubby/schemas/run-fields",
            export: "RunLiveProgressEvent",
          },
        },
        {
          key: "progressHistory",
          kind: "json",
          type: {
            module: "@cubby/schemas/run-fields",
            export: "RunProgressHistory",
          },
        },
        // Display history is bounded; replay identity is retained for the Run's lifetime.
        {
          key: "progressEventIds",
          kind: "json",
          type: {
            module: "@cubby/schemas/run-fields",
            export: "RunProgressEventIds",
          },
        },
        { key: "heartbeatAt", kind: "timestamp" },
        // Resumable position within `input`; the shape belongs to its purpose.
        {
          key: "progress",
          kind: "json",
          type: { module: "@cubby/schemas/run-fields", export: "RunProgress" },
        },
      ],
      indexes: [
        {
          // Compact partial index for live Run count(*) Index-Only Scans.
          name: "Run_live_id_idx",
          on: ["id"],
          where: "{deletedAt} IS NULL",
        },
        {
          // The referential-liveness audit reads Run tombstones (about 1% of
          // rows) without scanning retained Run payloads.
          name: "Run_deleted_id_idx",
          on: ["id"],
          where: "{deletedAt} IS NOT NULL",
        },
        {
          // Rarely set: runs are listed by vendor account, but the liveness
          // audit probes this reference by soft-deleted Vendor.
          name: "Run_vendorId_idx",
          on: ["vendorId"],
          where: "{vendorId} IS NOT NULL",
        },
        {
          // Support default Run list ordering by startedAt DESC NULLS LAST without full-population sorts.
          name: "Run_live_routine_startedAt_idx",
          on: [
            "routine",
            { column: "startedAt", desc: true },
            "shortcode",
            "id",
          ],
          where: "{deletedAt} IS NULL",
        },
        {
          // Bound active mail_discovery search_pace lookups to the recent completion window.
          name: "Run_mail_discovery_completed_endedAt_idx",
          on: ["ledgerPartyId", { column: "endedAt", desc: true }],
          where:
            "{deletedAt} IS NULL AND {purpose} = 'mail_discovery' AND {status} = 'completed' AND {endedAt} IS NOT NULL",
        },
        {
          // Narrow the opening population before evaluating the live phase.
          name: "Run_live_routine_purpose_trigger_idx",
          on: ["routine", "purpose", "trigger"],
          where: "{deletedAt} IS NULL",
        },
        {
          // Kernel health reads the latest completed Run's end time from the
          // index alone: `max("endedAt") WHERE status = 'completed'`.
          name: "Run_live_status_endedAt_idx",
          on: ["status", { column: "endedAt", desc: true }],
          where: "{deletedAt} IS NULL",
        },
        {
          // Kernel health's stuck-Run outer scan: bound active failed/paused_auth
          // Runs by `updatedAt` without fetching historical unretired failures.
          name: "Run_live_stuck_updatedAt_idx",
          on: ["status", { column: "updatedAt", desc: true }],
          where:
            "{deletedAt} IS NULL AND {retiredAt} IS NULL AND {status} IN ('failed', 'dispatch_failed', 'paused_auth')",
        },
        {
          // Settled coordinator disposal (`retireSettledCoordinatorsPage`) keysets
          // unretired terminal agent Runs oldest-first without scanning Run.
          name: "Run_retirable_coordinator_updatedAt_idx",
          on: ["updatedAt", "id"],
          where:
            "{agentSessionId} IS NOT NULL AND {retiredAt} IS NULL AND {purpose} <> 'agent_work' AND {status} IN ('completed', 'failed', 'cancelled', 'dispatch_failed')",
        },
        {
          // Kernel health's stuck-Run probe: a later completed Run of the same
          // purpose and party (`NOT EXISTS`) resolves from the index.
          name: "Run_live_purpose_party_status_createdAt_idx",
          on: ["purpose", "ledgerPartyId", "status", "createdAt"],
          where: "{deletedAt} IS NULL",
        },
        {
          // Current execution and repair reads must not scan retained Run payloads.
          name: "Run_live_status_failure_purpose_idx",
          on: ["status", "failureCode", "purpose"],
          where: "{deletedAt} IS NULL",
        },
        {
          name: "Run_party_started_idx",
          on: ["ledgerPartyId", { column: "startedAt", desc: true }],
        },
        {
          // Latest ended Run per party and purpose (`readLatestFailure` / health probes).
          name: "Run_live_party_purpose_endedAt_idx",
          on: ["ledgerPartyId", "purpose", { column: "endedAt", desc: true }],
          where: "{deletedAt} IS NULL AND {endedAt} IS NOT NULL",
        },
        { name: "Run_parent_started_idx", on: ["parentRunId", "startedAt"] },
        {
          // The AI summary admission scans ended non-ephemeral Runs by end time.
          name: "Run_ended_summary_idx",
          on: [{ column: "endedAt", desc: true }],
          where:
            "{endedAt} IS NOT NULL AND {trigger} <> 'ephemeral' AND {purpose} NOT IN ('ai_suggest', 'background')",
        },
        {
          // Mail import's attempted-revision probes otherwise read every Run input.
          name: "Run_party_evidenceRevision_idx",
          on: ["ledgerPartyId", { sql: "({input}->>'evidenceRevision')" }],
          where: "({input}->>'evidenceRevision') IS NOT NULL",
        },
        {
          // Email quality checks probe completed mail_import Run sources per page
          // instead of scanning and detoasting every Run row.
          name: "Run_completed_mail_import_sources_idx",
          on: [{ sql: "({input} -> 'sources') jsonb_path_ops" }],
          using: "gin",
          where:
            "{deletedAt} IS NULL AND {purpose} = 'mail_import' AND {status} = 'completed' AND jsonb_typeof({input} -> 'sources') = 'array'",
        },
        {
          name: "Run_vendorAccount_started_idx",
          on: ["vendorAccountId", { column: "startedAt", desc: true }],
        },
        {
          name: "Run_clientKey_unique",
          on: ["clientKey"],
          unique: true,
          where: "{clientKey} IS NOT NULL",
        },
        {
          name: "Run_dispatch_event_unique",
          on: ["dispatchEventId"],
          unique: true,
          where: "{dispatchEventId} IS NOT NULL",
        },
        {
          name: "Run_one_active_vendor_account_key",
          on: ["vendorAccountId"],
          unique: true,
          where:
            "{vendorAccountId} IS NOT NULL AND {status} IN ('running', 'paused', 'paused_auth', 'paused_offline')",
        },
        {
          // The admission owner enforces capacity and exclusive scopes. The index
          // independently refuses two running owners of the same query resource.
          name: "Run_one_active_mail_discovery",
          on: [
            "ledgerPartyId",
            { sql: "COALESCE({input}->>'mailboxId', '')" },
            {
              sql: "md5(COALESCE(CASE WHEN {progress}->'discoveryScope'->>'kind' = 'query' THEN {progress}->'discoveryScope'->>'key' END, ''))",
            },
          ],
          unique: true,
          where: "{purpose} = 'mail_discovery' AND {status} = 'running'",
        },
        {
          // One maintenance pass at a time: a cron and a "Run now" racing each
          // other lose the insert and return the active pass instead.
          name: "Run_one_active_maintenance",
          on: ["purpose"],
          unique: true,
          where:
            "{purpose} = 'maintenance' AND {status} IN ('running', 'paused_auth')",
        },
      ],
      checks: [
        { column: "trigger" },
        {
          name: "Run_import_party_check",
          sql: "{purpose} NOT IN ('account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'photo_inventory', 'purchase_repair', 'mail_discovery') OR ({ledgerPartyId} IS NOT NULL AND {actorLedgerPartyShortcode} IS NOT NULL)",
        },
        {
          column: "channel",
          values: ["web", "api", "mcp", "caldav", "system"],
        },
        { column: "status" },
        { column: "purpose" },
        { column: "cause" },
        {
          name: "Run_attempt_positive",
          sql: "{attempt} IS NULL OR {attempt} > 0",
        },
        {
          name: "Run_agent_model_check",
          sql: "{purpose} NOT IN ('mail_import', 'photo_inventory', 'purchase_repair') OR {coordinatorModel} IS NOT NULL",
        },
        {
          name: "Run_photo_inventory_no_vendor_check",
          sql: "{purpose} <> 'photo_inventory' OR {vendorAccountId} IS NULL",
        },
      ],
      unindexedReferences: {
        actorUserId: "runs are listed by ledger party; the user is a snapshot",
      },
    },
    filters: runFilters,
    capabilities: {
      auditable: false,
      images: {
        displaySources: [
          {
            relationPath: ["vendor"],
            sourceClass: "brand-mark",
          },
        ],
      },
      softDelete: false,
      // The run service and import writers own every write.
      lifecycle: "readOnly",
      dataQuality: {
        listHidden: true,
        // A run is a work receipt, not a thing to picture.
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [{ table: "Run", from: "vendorId", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Run", from: "vendorId", to: "id" },
          ]),
          { table: "PhotoRunImage", match: { runId: "id" } },
          { table: "RunOperation", match: { runId: "id" } },
          // Verified target tables read by `checks/run.ts` (Decision also
          // drives its synchronous trigger-maintained DecisionCurrentState
          // projection, which has no standalone UUID `id` column). Every target
          // table uses `peers: true` so `runQualityPeers` narrows invalidation
          // to only the completed Runs referencing the written rows instead of
          // sweeping every completed Run.
          {
            table: "Purchase",
            match: { id: "id" },
            columns: [
              "orderId",
              "statedTotalMinor",
              "date",
              "vendorId",
              "runId",
              "deletedAt",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "Expense",
            match: { id: "id" },
            columns: [
              "purchaseId",
              "productId",
              "name",
              "costMinor",
              "lineBasis",
              "productQuantity",
              "productQuantityUnit",
              "deletedAt",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "Product",
            match: { id: "id" },
            columns: [
              "name",
              "model",
              "brandId",
              "categoryId",
              "size",
              "color",
              "deletedAt",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "Email",
            match: { id: "id" },
            columns: ["orderMailId", "checksum", "status", "deletedAt"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "EmailPurchaseLink",
            match: { id: "id" },
            columns: ["emailId", "purchaseId", "kind"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "SourceOrderObservation",
            match: { id: "id" },
            columns: [
              "runId",
              "emailId",
              "purchaseId",
              "vendorId",
              "orderKey",
              "extraction",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "Shipment",
            match: { id: "id" },
            columns: ["purchaseId", "deletedAt"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "ShipmentObservation",
            match: { id: "id" },
            columns: ["shipmentId", "sourceCaptureId", "supersededById"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "ShipmentObservationCapture",
            match: { id: "id" },
            columns: ["observationId", "captureId"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "ShipmentSourceCapture",
            match: { id: "id" },
            columns: ["emailId", "checksum"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "EntityAttachment",
            match: { id: "id" },
            columns: [
              "entityKind",
              "entityId",
              "imageId",
              "role",
              "purpose",
              "deletedAt",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "EntityExternalId",
            match: { id: "id" },
            columns: [
              "entityKind",
              "entityId",
              "source",
              "kind",
              "externalId",
              "deletedAt",
            ],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "InventoryEntry",
            match: { id: "id" },
            columns: ["shortcode", "productId", "deletedAt"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "Image",
            match: { id: "id" },
            columns: ["deletedAt"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "BrowserOrderLocator",
            match: { id: "id" },
            columns: [
              "ledgerPartyId",
              "vendorId",
              "orderKey",
              "orderId",
              "purchaseId",
              "detailUrl",
              "verifiedAt",
            ],
            previous: ["ledgerPartyId", "orderKey", "purchaseId", "vendorId"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
          {
            table: "BrowserRepairProposal",
            match: { runId: "id" },
            columns: ["runId", "status", "purchaseId", "productId"],
          },
          {
            table: "Decision",
            match: { id: "id" },
            columns: ["channel", "subject", "slot", "field", "kind", "value"],
            targetWhere: completedUnretiredRun,
            peers: true,
          },
        ],
        checks: [
          {
            id: "run_attribution",
            satisfiedLabel: "Actor attributed",
            placement: { field: "actorName" },
            facet: "provenance",
            kind: "defect",
            label: "Actor attribution",
            message: "The run has no recorded actor name.",
          },
          {
            id: "run_timeline",
            satisfiedLabel: "Timeline recorded",
            placement: { section: "trace" },
            facet: "integrity",
            kind: "defect",
            label: "Run timeline",
            message:
              "The run ends before it starts or its terminal status has no end time.",
          },
          {
            id: "run_target_outcomes",
            satisfiedLabel: "Target outcomes recorded",
            placement: { section: "work" },
            facet: "integrity",
            kind: "defect",
            label: "Target outcomes",
            message:
              "A completed targeted run has no targets or has an unfinished or unexplained target outcome.",
          },
        ],
      },
    },
    analytics: {
      measures: [
        {
          id: "count",
          label: "Runs",
          shortLabel: "Runs",
          domain: "system",
          description: "Recorded runs over time.",
          dateField: "createdAt",
          value: "count",
          defaultChart: "bar",
          countNoun: ["run", "runs"],
          dimensions: [
            { groupBy: "purpose", field: "purpose", filterId: "purpose" },
            { groupBy: "trigger", field: "trigger", filterId: "trigger" },
            { groupBy: "status", field: "status", filterId: "status" },
            { groupBy: "routine", field: "routine", filterId: "routine" },
            {
              groupBy: "ledgerPartyId",
              field: "ledgerPartyId",
              filterId: "ledgerPartyId",
            },
            { groupBy: "vendorId", field: "vendorId", filterId: "vendorId" },
          ],
          filters: [
            { key: "purpose", filterId: "purpose" },
            { key: "trigger", filterId: "trigger" },
            { key: "status", filterId: "status" },
            { key: "routine", filterId: "routine" },
            { key: "ledgerPartyId", filterId: "ledgerPartyId" },
            { key: "vendorId", filterId: "vendorId" },
          ],
          supportsCompare: true,
        },
      ],
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/run/server/repo/run",
      },
    },
  },
  (r) => [
    r
      .path("image", "many", [
        { edge: "PhotoRunImage.runId", direction: "incoming" },
        { edge: "PhotoRunImage.imageId", direction: "outgoing" },
      ])
      .named("source-images", "Source images"),
    r.field("vendorAccountId").named("vendor-account", "Vendor account"),
    r.field("ledgerPartyId").named("ledger-party", "Member"),
    r.field("predecessorRunId").named("predecessor", "Predecessor", {
      inverseOmit:
        "A run links its predecessor; a retry chain is short and read from the newest run back.",
    }),
    r.field("parentRunId").named("parent", "Parent Run"),
    r
      .path("run", "many", [{ edge: "Run.parentRunId", direction: "incoming" }])
      .named("children", "Child Runs"),
    r
      .path("purchase", "many", [
        { edge: "Purchase.runId", direction: "incoming" },
      ])
      .named("purchases", "Purchases"),
  ],
);
