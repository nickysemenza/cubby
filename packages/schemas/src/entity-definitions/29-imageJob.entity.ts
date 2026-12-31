import { presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import {
  hiddenField,
  readField,
  readOnly,
  timestampField,
} from "./field-policy";
import { withQuiet } from "./select-control-options.js";
import type { EnumIcon } from "@cubby/schemas/values/enum-palette";
import { z } from "zod";
import { AI_USAGE_RAW_RETENTION_DAYS } from "../ai-cost";
import { dateTime } from "../codec";
import {
  ACTIVITY_KIND_LABEL,
  imageProcessingJobKind,
  imageProcessingJobState,
} from "../activity-fields.js";
import {
  deviceShortcode,
  imageShortcode,
  runShortcode,
  shortcodeSchema,
} from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";

const KIND_GLYPH = {
  subject_lift: "cutOut",
  describe_image: "describeImage",
  identify_image: "scan",
} satisfies Record<z.infer<typeof imageProcessingJobKind>, EnumIcon>;
const kindOptions = imageProcessingJobKind.options.map((value) => ({
  value,
  label: ACTIVITY_KIND_LABEL[value],
  glyph: KIND_GLYPH[value],
}));

const stateOptions = [
  {
    value: "pending",
    label: "Queued",
    color: "neutral-status",
    stage: "waiting",
  },
  {
    value: "waiting_for_device",
    label: "Waiting for Apple",
    color: "warning",
    stage: "waiting",
  },
  {
    value: "leased",
    label: "Processing",
    color: "info",
    stage: "working",
  },
  {
    value: "ready",
    label: "Completed",
    color: "positive",
    stage: "done",
  },
  {
    value: "skipped",
    label: "Skipped",
    color: "neutral-status",
    stage: "ended",
  },
  {
    value: "failed",
    label: "Needs attention",
    color: "destructive",
    stage: "stuck",
  },
] satisfies {
  value: string;
  label: string;
  color?: import("@cubby/schemas/values/enum-palette").ColorToken;
  glyph?: import("@cubby/schemas/values/enum-palette").EnumIcon;
  stage?: import("../field-provenance").RecordStage;
}[];

/**
 * One durable unit of image work (subject lift, description, identification)
 * for one Image source and processor revision. Postgres is authoritative; the
 * Worker queue and the Apple companion only claim and complete these rows, so
 * every client reads them through the generic list and detail.
 */
const { definition, readSchemas } = defineEntityModel({
  key: "imageJob",
  edges: [
    fkEdge({
      column: "ImageProcessingEvent.jobId",
      from: "row:ImageProcessingEvent",
      to: "imageJob",
      ownership: { kind: "column", column: "ImageProcessingEvent.jobId" },
      toEnd: {
        role: "history",
        label: "events",
        description: "A step this job's processing recorded.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Image jobs are never soft-deleted; their attempts, events and memberships are append-only history.",
        },
      },
    }),
    fkEdge({
      column: "ImageProcessingSubmissionJob.jobId",
      from: "row:ImageProcessingSubmissionJob",
      to: "imageJob",
      ownership: {
        kind: "column",
        column: "ImageProcessingSubmissionJob.jobId",
      },
      toEnd: {
        role: "history",
        label: "submissions",
        description:
          "A schedule or retry request that included this job, with its disposition.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Image jobs are never soft-deleted; their attempts, events and memberships are append-only history.",
        },
      },
    }),
  ],

  names: { singular: "Image job", plural: "Image jobs" },
  route: { basePath: "image-jobs" },
  // The table keeps its storage name; the job's UUID is the queue and lease identity.
  table: "ImageProcessingJob",
  identifiers: { brand: "ImageJobId", shortcode: "IPR-" },
  presentation: {
    titleField: "displayName",
    domain: null,
    description:
      "Image processing work: subject lifts, descriptions and identifications, with every attempt.",
    // Queue attempts for operators; images open from their owning records.
    nativeBrowse: false,
    emptyState: {
      title: "No image jobs yet",
      description:
        "Uploading an image schedules its subject lift, description and identification.",
    },
    sameOutput: [["field:leaseDeviceId", "relation:lease-device"]],
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          { title: "Attempts", show: "field:attempts", jump: "attempts" },
          { title: "Duration", show: "field:durationMs" },
          { title: "Recorded AI cost", show: "field:chargedCost" },
        ],
      },
      {
        kind: "report",
        id: "attempts",
        title: "Attempts and events",
        weight: "answer",
        report: "imageJob.attempts",
      },
      {
        kind: "facts",
        id: "status-details",
        title: "Error and waiting",
        weight: "answer",
        fields: ["lastError", "waitingOn"],
      },
      {
        kind: "facts",
        id: "about",
        title: "About",
        fields: ["kind", "imageId", "runId", "lastExecutor"],
      },
      {
        kind: "facts",
        id: "execution",
        title: "Execution",
        fields: [
          "leaseDeviceId",
          "leaseExpiresAt",
          "dispatchedAt",
          "completedAt",
          "standardCost",
        ],
      },
      {
        kind: "facts",
        id: "technical",
        title: "Technical details",
        weight: "evidence",
        fields: ["processorRevision"],
      },
    ],
    detail: {
      hero: {
        chip: "state",
      },
    },
    list: {
      embeddedColumns: [
        "kind",
        "state",
        "imageId",
        "attempts",
        "chargedCost",
        "completedAt",
      ],
      rail: [{ field: "createdAt" }],
      // The thumbnail borrows the Image the job processes; quality is the job's own checks.

      savedViews: [
        {
          id: "attention",
          label: "Needs attention",
          description: "Image jobs that ended with a failure",
          filters: [{ id: "state", value: ["failed"] }],
        },
        {
          id: "queued",
          label: "Queued",
          description: "Image jobs awaiting processing",
          filters: [{ id: "state", value: ["pending"] }],
        },
        {
          id: "processing",
          label: "Processing",
          description:
            "Image jobs an attempt holds a live lease on, with the device and when the lease lapses",
          filters: [{ id: "state", value: ["leased"] }],
          layout: {
            columnVisibility: {
              completedAt: false,
              leaseDeviceId: true,
              leaseExpiresAt: true,
            },
          },
        },
      ],
    },
  },
  model: {
    fields: [
      hiddenField("id", "identifier", shortcodeSchema("imageJob")),
      hiddenField("displayName", "text", z.string().min(1), {
        provenance: {
          kind: "derived",
          sources: [{ label: "Kind" }, { label: "Image" }],
        },
        explanation: {
          ruleId: "image-job.display-name",
          description: "The kind of work and the Image it processes.",
        },
      }),
      readField("kind", "enum", imageProcessingJobKind, {
        column: { specialized: "enum:kind" },
        control: { kind: "select", options: kindOptions },
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Execution",
          optionRole: "category",
          optionColor: "neutral-status",
          listOrder: 2,
        },
      }),
      {
        key: "state",
        column: {
          specialized: "enum:state",
          enum: { values: [...imageProcessingJobState.options] },
        },
        kind: "enum",
        control: { kind: "select", options: withQuiet(stateOptions, "ready") },
        display: {
          mobile: { slot: "meta", priority: 20 },
          columnGroup: "Execution",
          width: "sm",
          optionRole: "status",
          optionColor: "neutral-status",
          listOrder: 1,
        },
        validation: readOnly(imageProcessingJobState),
        explanation: {
          ruleId: "image-job.state",
          description:
            "Shows the stored job outcome. An active lease shows the job is processing until the lease expires.",
        },
      },
      readField("imageId", "identifier", imageShortcode, {
        column: true,
        reference: { entity: "image" },
        display: { columnGroup: "Scope", listOrder: 3 },
      }),
      {
        key: "runId",
        column: true,
        kind: "identifier",
        nullable: true,
        // Background maintenance schedules jobs without a requesting Run.
        reference: { entity: "run" },
        display: { columnGroup: "Scope", listHidden: true },
        validation: readOnly(runShortcode.nullable()),
      },
      readField("attempts", "number", z.int().nonnegative(), {
        column: { defaultValue: 0 },
        display: { columnGroup: "Execution" },
      }),
      {
        key: "lastExecutor",
        kind: "text",
        nullable: true,
        display: {
          columnGroup: "Execution",
          columnLabel: "Executor",
          listHidden: true,
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Latest attempt" }],
        },
        explanation: {
          ruleId: "image-job.last-executor",
          description:
            "Where the latest attempt ran: AI Gateway or the Apple device that claimed it.",
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("lastError", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: {
          columnGroup: "Execution",
          columnLabel: "Last error",
          listHidden: true,
        },
      }),
      {
        key: "waitingOn",
        kind: "text",
        nullable: true,
        display: {
          mobile: { slot: "meta", priority: 30 },
          columnGroup: "Execution",
          listHidden: true,
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Job and attempt holder" }],
        },
        explanation: {
          ruleId: "image-job.waiting-on",
          description:
            "What the open job waits on now: a due slot, any Apple device, AI funding, a backoff, or the device holding its lease (an expired lease says so). Empty once the job settles.",
        },
        validation: readOnly(z.string().nullable().default(null)),
      },
      {
        key: "leaseDeviceId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "device" },
        display: {
          columnGroup: "Execution",
          columnLabel: "Device",
          listHidden: true,
        },
        explanation: {
          ruleId: "image-job.lease-device",
          description:
            "The Apple device whose attempt holds the job's lease now, live or expired. Empty when no device holds it.",
        },
        validation: readOnly(deviceShortcode.nullable().default(null)),
      },
      {
        key: "leaseExpiresAt",
        kind: "timestamp",
        nullable: true,
        display: {
          columnGroup: "Execution",
          columnLabel: "Lease ends",
          format: "timestamp",
          listHidden: true,
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Job lease" }],
        },
        explanation: {
          ruleId: "image-job.lease-expires-at",
          description:
            "When the running attempt's lease lapses unless its device renews it. Past it, any device may reclaim the job.",
        },
        validation: readOnly(dateTime.nullable().default(null)),
      },
      {
        key: "durationMs",
        kind: "number",
        nullable: true,
        display: { list: false, columnLabel: "Duration (ms)" },
        provenance: {
          kind: "derived",
          sources: [{ label: "Dispatch and completion times" }],
        },
        explanation: {
          ruleId: "image-job.duration",
          description: "Milliseconds from dispatch to completion.",
        },
        validation: readOnly(z.number().nonnegative().nullable()),
      },
      {
        key: "chargedCost",
        kind: "number",
        label: "Recorded charged cost",
        display: {
          columnGroup: "Recorded cost",
          columnBar: true,
          columnLabel: "Recorded",
          format: "currency",
          listOrder: 4,
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Retained AI usage of this job's attempts" }],
        },
        explanation: {
          ruleId: "image-job.charged-cost",
          description: `Recorded charges for this job. A linked run may include the same charges. After ${AI_USAGE_RAW_RETENTION_DAYS} days, individual calls roll up into daily totals. Older attempts can show zero unless a saved answer preserves the cost.`,
        },
        validation: readOnly(z.number()),
      },
      {
        key: "standardCost",
        kind: "number",
        label: "Recorded standard cost",
        display: {
          list: false,
          columnGroup: "Recorded cost",
          columnLabel: "Recorded list",
          format: "currency",
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Retained AI usage of this job's attempts" }],
        },
        explanation: {
          ruleId: "image-job.standard-cost",
          description: `List price of the calls still on record. After ${AI_USAGE_RAW_RETENTION_DAYS} days, individual calls roll up into daily totals. Older attempts can show zero unless a saved answer preserves the cost.`,
        },
        validation: readOnly(z.number()),
      },
      readField("processorRevision", "number", z.int(), {
        column: true,
        display: { list: false, format: "identifier" },
      }),
      readField("dispatchedAt", "timestamp", dateTime.nullable(), {
        column: true,
        nullable: true,
        display: { list: false, format: "timestamp" },
      }),
      readField("completedAt", "timestamp", dateTime.nullable(), {
        column: true,
        nullable: true,
        display: {
          columnGroup: "Execution",
          format: "timestamp",
          listOrder: 6,
        },
      }),
      timestampField("createdAt", { format: "timestamp", listOrder: 5 }),
      timestampField("updatedAt"),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      // Execution state: this row is the only owner (docs/jobs.md#image-processing).
      { output: false, key: "lane", column: true, kind: "text" },
      {
        output: false,
        key: "runAt",
        column: { defaultSql: "now()" },
        kind: "timestamp",
      },
      {
        output: false,
        key: "leaseUntil",
        column: true,
        kind: "timestamp",
        nullable: true,
      },
      {
        output: false,
        key: "failures",
        column: { defaultValue: 0 },
        kind: "number",
      },
      {
        output: false,
        key: "waitReason",
        column: true,
        kind: "text",
        nullable: true,
      },
    ],

    rows: {
      submissions: {
        label: "Submissions",
        path: [
          {
            edge: "ImageProcessingSubmissionJob.jobId",
            direction: "incoming",
          },
          {
            edge: "ImageProcessingSubmissionJob.submissionId",
            direction: "outgoing",
          },
        ],
      },
    },
    derived: {
      // Every submission that scheduled or retried the job, not only its first.
      submissionId: { via: "submissions.publicId" },
      // Displayed state uses the stored outcome and the current lease expiry.
      state: {
        type: "enum",
        options: [...imageProcessingJobState.options],
      },
    },
    sort: { fields: ["createdAt", "completedAt", "state", "kind"] },
  },
  fields: {
    create: null,
    update: null,
  },
  storage: {
    columns: [
      {
        key: "derivativeId",
        kind: "identifier",
        reference: "imageDerivative",
      },
      { key: "sourceContentHash", kind: "text", notNull: true },
      // The first submission; retries join later ones through ImageProcessingSubmissionJob.
      {
        key: "submissionId",
        kind: "identifier",
        reference: "imageProcessingSubmission",
      },
      { key: "attemptId", kind: "identifier" },
      { key: "askId", kind: "identifier" },
      { key: "supersededAt", kind: "timestamp" },
      { key: "runtime", kind: "json" },
      { key: "result", kind: "json" },
    ],
    indexes: [
      {
        name: "ImageProcessingJob_current_step_key",
        unique: true,
        on: ["imageId", "kind"],
        where: "{supersededAt} IS NULL AND {deletedAt} IS NULL",
      },
      { on: ["imageId", { column: "createdAt", desc: true }] },
      {
        name: "ImageProcessingJob_open_idx",
        on: ["lane", "runAt"],
        where: "{state} = 'pending'",
      },
      {
        // Serves `id = $1 OR "askId" = $2` lookups/updates via BitmapOr and
        // direct Ask-to-job joins without scanning the full table.
        name: "ImageProcessingJob_askId_idx",
        on: ["askId"],
        where: "{askId} IS NOT NULL",
      },
    ],
    checks: [
      {
        name: "ImageProcessingJob_lane_check",
        sql: "{lane} IN ('cloud', 'device')",
      },
      {
        name: "ImageProcessingJob_waitReason_check",
        sql: "{waitReason} IN ('provider_capacity', 'ai_funding_window', 'device', 'rate_limit')",
      },
      { name: "ImageProcessingJob_failures_check", sql: "{failures} >= 0" },
      { name: "ImageProcessingJob_kind_check", column: "kind", bare: true },
      {
        name: "ImageProcessingJob_state_check",
        column: "state",
        values: imageProcessingJobState.options,
        bare: true,
      },
      { name: "ImageProcessingJob_attempts_check", sql: "{attempts} >= 0" },
    ],
  },
  filters: {
    schema: {
      module: "@cubby/schemas/image-job",
      export: "imageJobFilterFields",
    },
    descriptors: [
      {
        columnId: "kind",
        kind: "multiselect",
        placeholder: "Filter by kind...",
        deriveSchema: true,
        options: kindOptions,
      },
      {
        columnId: "state",
        kind: "multiselect",
        placeholder: "Filter by state...",
        deriveSchema: true,
        derived: true,
        options: stateOptions,
      },
      {
        columnId: "imageId",
        kind: "idMulti",
        placeholder: "Filter by Image...",
        brandRef: { entity: "image" },
        deriveSchema: true,
      },
      {
        columnId: "runId",
        kind: "idMulti",
        placeholder: "Filter by Run...",
        brandRef: { entity: "run" },
        deriveSchema: true,
      },
      {
        // A job joins every submission that scheduled or retried it
        // (`ImageProcessingSubmissionJob`), so this is membership, not a column.
        columnId: "submissionId",
        kind: "multiselect",
        placeholder: "Filter by submission...",
      },
      {
        columnId: "createdAt",
        kind: "range",
        placeholder: "Filter by created date...",
        deriveSchema: true,
      },
      {
        columnId: "dispatchedAt",
        label: "Dispatched",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "dispatchedAtFrom",
          to: "dispatchedAtTo",
          presence: "dispatchedAtPresenceFilter",
        },
        placeholder: "Filter by dispatch time...",
        options: presenceOptions("Dispatched"),
      },
      {
        columnId: "completedAt",
        label: "Completed",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "completedAtFrom",
          to: "completedAtTo",
          presence: "completedAtPresenceFilter",
        },
        placeholder: "Filter by completion time...",
        options: presenceOptions("Completed"),
      },
      {
        columnId: "updatedAt",
        label: "Updated",
        kind: "range",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter by updated date...",
      },
    ],
  },

  search: false,
  capabilities: {
    auditable: false,
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["image"],
          sourceClass: "subject-evidence",
          galleryEligible: true,
        },
      ],
    },
    softDelete: false,
    delete: null,
    merge: false,
    lifecycle: "readOnly",
    dataQuality: {
      displayImage: false,
      inputs: [
        {
          table: "Image",
          match: { id: "imageId" },
          columns: ["sha256", "contentType", "deletedAt"],
          path: [{ table: "ImageProcessingJob", from: "imageId", to: "id" }],
        },
        {
          table: "AiAnalysis",
          match: { entityId: "imageId" },
          columns: [
            "entityKind",
            "entityId",
            "feature",
            "provider",
            "model",
            "promptVersion",
            "resultSchemaRevision",
            "inputFingerprint",
            "result",
            "deletedAt",
          ],
          path: [{ table: "ImageProcessingJob", from: "imageId", to: "id" }],
        },
      ],
      checks: [
        {
          id: "image_job_failed",
          satisfiedLabel: "No action needed",
          placement: { field: "state" },
          facet: "integrity",
          kind: "defect",
          label: "Processing",
          message:
            "Processing needs attention; its last error and attempts are retained.",
        },
        {
          id: "image_job_unexplained_skip",
          satisfiedLabel: "Skip reason recorded",
          placement: { field: "lastError" },
          facet: "provenance",
          kind: "defect",
          label: "Skip reason",
          message: "The job was skipped without a recorded reason.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/image-job/server/repo",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r
      .query("imageLeaseDevice", "one")
      .named("lease-device", "Current lease device"),
    r.field("runId").named("run", "Requesting Run"),
  ],
  readSchemas,
);
