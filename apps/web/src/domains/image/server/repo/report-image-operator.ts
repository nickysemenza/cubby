import { entitySchema } from "@cubby/schemas/entity";
import { entityAttachmentStorage } from "@cubby/schemas/entity-attachment";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { IMAGE_METADATA_REVISION } from "@cubby/schemas/image";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { imageProcessingContract } from "~/domains/image-processing/image-processing.contract";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  formatDuration,
  httpLink,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

const imageRow = z.object({
  id: z.uuid(),
  status: z.string(),
  contentType: z.string().nullable(),
  detectedContentType: z.string().nullable(),
  size: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  storageStatus: z.string().nullable(),
  renderStatus: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  hasHash: z.boolean(),
  hasMetadata: z.boolean(),
  metadataRevision: z.number().nullable(),
  metadataOutcome: z.string().nullable(),
  metadataError: z.string().nullable(),
  capturedAt: z.string().nullable(),
  source: z.string().nullable(),
  sourcePageUrl: z.string().nullable(),
  photoEmbeddedAt: z.string().nullable(),
  photoEmbedFailedAt: z.string().nullable(),
  photoEmbedAttempts: z.number(),
});

const jobRow = z.object({
  shortcode: z.string().nullable(),
  kind: z.string(),
  state: z.string(),
  attempts: z.number(),
  lastError: z.string().nullable(),
  waitReason: z.string().nullable(),
  lane: z.string(),
  run: z.string().nullable(),
  createdAt: z.string(),
  durationMs: z.number().nullable(),
  superseded: z.boolean(),
});

const eventRow = z.object({
  id: z.uuid(),
  event: z.string(),
  level: z.string(),
  source: z.string(),
  attempt: z.number().nullable(),
  kind: z.string(),
  occurredAt: z.string(),
});

const attachmentRow = z.object({
  kind: entitySchema,
  shortcode: z.string(),
  role: z.string(),
  purpose: z.string().nullable(),
});

const JOB_LABEL: Record<string, string> = {
  describe_image: "Description",
  identify_image: "Product identification",
  subject_lift: "Subject cutout",
};

const jobState = (job: z.infer<typeof jobRow>): ReportRecordRow["state"] => {
  if (job.superseded) return { kind: "skipped", label: "Superseded" };
  switch (job.state) {
    case "ready":
      return { kind: "done", label: "Ready" };
    case "failed":
      return { kind: "failed", label: "Failed" };
    case "skipped":
      return { kind: "skipped", label: "Skipped" };
    case "leased":
      return { kind: "running", label: "Running" };
    case "waiting_for_device":
      return { kind: "warning", label: "Waiting for device" };
    default:
      return { kind: "not_reached", label: "Pending" };
  }
};

/**
 * `image.operator`: one file's pipeline — R2 integrity (stored bytes, decode, metadata), the
 * embedded-metadata and photo-embedding stages, each processing job (description, cutout,
 * identification) with its real timings and latest events, and the records it is attached to.
 */
export async function imageOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [file] = await operatorRows(
    db,
    imageRow,
    sql`SELECT i.id::text AS id, i.status, i."contentType", i."detectedContentType", i.size::float8 AS size, i.width, i.height,
      i."storageStatus", i."renderStatus", ${isoText(sql`i."verifiedAt"`)} AS "verifiedAt",
      i."perceptualHash" IS NOT NULL AS "hasHash", i."embeddedMetadata" IS NOT NULL AS "hasMetadata",
      i."metadataRevision", i."metadataOutcome", i."metadataError",
      ${isoText(sql`i."capturedAt"`)} AS "capturedAt", i.source, i."sourcePageUrl",
      ${isoText(sql`i."photoEmbeddedAt"`)} AS "photoEmbeddedAt", ${isoText(sql`i."photoEmbedFailedAt"`)} AS "photoEmbedFailedAt",
      i."photoEmbedAttempts"
    FROM "Image" i WHERE i.shortcode = ${code} AND ${notDeleted("i")} LIMIT 1`,
  );
  if (!file)
    return {
      blocks: [{ kind: "note", text: "This image is deleted.", tone: "muted" }],
    };
  const [jobs, events, attachments] = await Promise.all([
    operatorRows(
      db,
      jobRow,
      sql`SELECT j.shortcode, j.kind, j.state, j.attempts, j."lastError", j."waitReason", j.lane, r.shortcode AS run,
        ${isoText(sql`j."createdAt"`)} AS "createdAt",
        (extract(epoch from (j."completedAt" - coalesce(j."dispatchedAt", j."createdAt"))) * 1000)::float8 AS "durationMs",
        j."supersededAt" IS NOT NULL AS superseded
      FROM "ImageProcessingJob" j LEFT JOIN "Run" r ON r.id = j."runId"
      WHERE j."imageId" = ${file.id}::uuid AND ${notDeleted("j")}
      ORDER BY j."supersededAt" IS NOT NULL, j."createdAt" DESC LIMIT 12`,
    ),
    operatorRows(
      db,
      eventRow,
      sql`SELECT e.id::text AS id, e.event, e.level, e.source, e.attempt, j.kind, ${isoText(sql`e."occurredAt"`)} AS "occurredAt"
      FROM "ImageProcessingEvent" e JOIN "ImageProcessingJob" j ON j.id = e."jobId"
      WHERE j."imageId" = ${file.id}::uuid ORDER BY e."occurredAt" DESC LIMIT 15`,
    ),
    operatorRows(
      db,
      attachmentRow,
      sql`SELECT e.kind, e.shortcode, a.role, a.purpose
      FROM ${sql.identifier(entityAttachmentStorage.table)} a JOIN "Entity" e ON e.id = a."entityId"
      WHERE a."imageId" = ${file.id}::uuid AND ${notDeleted("a")} AND ${notDeleted("e")}
        AND e.shortcode IS NOT NULL
      ORDER BY a."createdAt" LIMIT 20`,
    ),
  ]);

  let health: OperatorHealth = "ok";
  const notes: string[] = [];
  const raise = (to: OperatorHealth, note: string) => {
    health = worseOperatorHealth(health, to);
    notes.push(note);
  };
  if (file.storageStatus === "missing") raise("error", "Missing from storage");
  if (file.storageStatus === "metadata_mismatch")
    raise("warning", "Stored bytes disagree with metadata");
  if (file.renderStatus === "failed") raise("error", "Failed to render");
  if (file.metadataOutcome)
    raise("warning", `Metadata ${file.metadataOutcome.replaceAll("_", " ")}`);
  if (file.photoEmbedFailedAt && !file.photoEmbeddedAt)
    raise("warning", "Photo search embedding failed");
  const metadataCurrent = file.metadataRevision === IMAGE_METADATA_REVISION;
  const metadataPending =
    !file.metadataOutcome &&
    !metadataCurrent &&
    file.status === "UPLOADED" &&
    file.contentType?.startsWith("image/") === true;
  const current = jobs.filter((job) => !job.superseded);
  const processingPending = current.some(
    (job) => !["ready", "failed", "skipped"].includes(job.state),
  );
  const failedJobs = current.filter((job) => job.state === "failed");
  if (failedJobs.length)
    raise(
      "warning",
      `${failedJobs.map((job) => JOB_LABEL[job.kind] ?? job.kind).join(", ")} failed`,
    );
  const stuck = current.filter(
    (job) =>
      (job.state === "pending" || job.state === "leased") &&
      Date.now() - Date.parse(job.createdAt) > 6 * 60 * 60_000,
  );
  if (stuck.length) raise("stalled", "Processing has not finished in 6h");
  if (!attachments.length && file.status !== "PENDING")
    notes.push("Not attached");

  const integrityRows: ReportRecordRow[] = [
    {
      entity: null,
      id: null,
      key: "storage",
      title: "Stored bytes",
      trailing:
        file.size === null ? null : `${Math.round(file.size / 1024)} KB`,
      state:
        file.storageStatus === "available"
          ? { kind: "done", label: "Available" }
          : file.storageStatus === "missing"
            ? { kind: "failed", label: "Missing" }
            : file.storageStatus === "metadata_mismatch"
              ? { kind: "warning", label: "Mismatch" }
              : { kind: "not_reached", label: "Unverified" },
      lines: [
        {
          text:
            [
              file.contentType,
              file.detectedContentType &&
              file.detectedContentType !== file.contentType
                ? `detected ${file.detectedContentType}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ") || "Unknown type",
          tone: "muted",
        },
        ...(file.verifiedAt
          ? [{ text: `Checked ${file.verifiedAt}`, tone: "muted" as const }]
          : []),
      ],
    },
    {
      entity: null,
      id: null,
      key: "render",
      title: "Decode",
      trailing:
        file.width && file.height ? `${file.width}×${file.height}` : null,
      state:
        file.renderStatus === "verified"
          ? { kind: "done", label: "Verified" }
          : file.renderStatus === "failed"
            ? { kind: "failed", label: "Failed" }
            : { kind: "not_reached", label: "Headers only" },
      lines: file.hasHash
        ? [{ text: "Perceptual hash recorded", tone: "muted" }]
        : undefined,
    },
    {
      entity: null,
      id: null,
      key: "metadata",
      title: "Embedded metadata",
      trailing: file.capturedAt,
      state: file.metadataOutcome
        ? { kind: "warning", label: file.metadataOutcome.replaceAll("_", " ") }
        : metadataPending
          ? { kind: "not_reached", label: "Pending" }
          : metadataCurrent
            ? { kind: "done", label: file.hasMetadata ? "Read" : "None found" }
            : { kind: "skipped", label: "Not applicable" },
      lines: file.metadataError
        ? [{ text: file.metadataError, tone: "warning" }]
        : undefined,
    },
    {
      entity: null,
      id: null,
      key: "embedding",
      title: "Photo search embedding",
      trailing: file.photoEmbedAttempts
        ? countLabel(file.photoEmbedAttempts, "attempt")
        : null,
      state: file.photoEmbeddedAt
        ? { kind: "done", label: "Embedded" }
        : file.photoEmbedFailedAt
          ? { kind: "failed", label: "Failed" }
          : { kind: "not_reached", label: "Not embedded" },
      lines: [
        ...(file.photoEmbeddedAt
          ? [{ text: file.photoEmbeddedAt, tone: "muted" as const }]
          : []),
        ...(file.photoEmbedFailedAt
          ? [
              {
                text: `Failed ${file.photoEmbedFailedAt}`,
                tone: "muted" as const,
              },
            ]
          : []),
      ],
    },
  ];

  const commands: ReportCommand[] = failedJobs.length
    ? [
        {
          id: `operator:retry-processing:${code}`,
          label: "Retry failed processing",
          prominent: true,
          confirm: null,
          request: operationCommandRequest(imageProcessingContract, "retry", {
            id: code,
          }),
        },
      ]
    : [];

  const blocks: ReportBlock[] = [
    {
      kind: "records",
      key: "operator:integrity",
      title: "Storage and integrity",
      empty: "",
      presentation: "timeline",
      rows: integrityRows,
    },
    {
      kind: "records",
      key: "operator:jobs",
      title: "Processing",
      empty: "No processing jobs.",
      rows: jobs.map((job, index): ReportRecordRow => ({
        entity: job.run ? "run" : null,
        id: job.run,
        key: `job:${job.shortcode ?? index}`,
        title: JOB_LABEL[job.kind] ?? job.kind,
        trailing: formatDuration(job.durationMs),
        state: jobState(job),
        badges: [
          { label: job.lane },
          ...(job.attempts > 1
            ? [{ label: `${job.attempts} attempts`, tone: "warning" as const }]
            : []),
        ],
        lines: [
          { text: `Created ${job.createdAt}`, tone: "muted" },
          ...(job.waitReason
            ? [{ text: job.waitReason, tone: "muted" as const }]
            : []),
          ...(job.lastError
            ? [
                {
                  text: job.lastError.slice(0, 600),
                  tone: "destructive" as const,
                },
              ]
            : []),
        ],
      })),
      commands,
    },
    {
      kind: "records",
      key: "operator:events",
      title: "Processing events",
      empty: "No processing events.",
      disclosureLabel: "Show events",
      rows: events.map((event): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `event:${event.id}`,
        title: event.event.replaceAll("_", " "),
        trailing: event.occurredAt,
        state:
          event.level === "error"
            ? { kind: "failed", label: "Error" }
            : event.level === "warning" || event.level === "warn"
              ? { kind: "warning", label: "Warning" }
              : { kind: "done", label: event.source },
        lines: [
          {
            text: `${JOB_LABEL[event.kind] ?? event.kind}${event.attempt ? ` · attempt ${event.attempt}` : ""}`,
            tone: "muted",
          },
        ],
      })),
    },
    {
      kind: "records",
      key: "operator:attachments",
      title: "Attached to",
      empty: "Not attached to any record.",
      rows: attachments.map((row): ReportRecordRow => ({
        entity: row.kind,
        id: row.shortcode,
        title: row.shortcode,
        trailing: row.purpose ?? row.role,
      })),
    },
  ];
  const source = httpLink("Source page", file.sourcePageUrl);
  if (source)
    blocks.push({
      kind: "records",
      key: "operator:source",
      title: "Source",
      empty: "",
      rows: [
        {
          entity: null,
          id: null,
          key: "source",
          title: file.source ?? "External page",
          trailing: null,
          externalLink: source,
        },
      ],
    });
  return {
    blocks,
    operator: {
      health,
      summary: notes.length
        ? notes.join(" · ")
        : file.storageStatus === "available" &&
            file.renderStatus === "verified" &&
            !metadataPending &&
            !processingPending
          ? "Stored, decoded and processed"
          : "Image checks or processing pending",
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
