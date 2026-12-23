import {
  ACTIVITY_KIND_LABEL,
  imageProcessingJobKind,
} from "@cubby/schemas/activity";
import {
  type ImageJobRawOut as RawImageJobOut,
  imageJobRawOut as rawImageJobOut,
} from "@cubby/schemas/entity-contracts/imageJob";
import { describeWorkWaitingOn } from "@cubby/schemas/execution";
import {
  deviceShortcode,
  type DeviceShortcode,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";

import { imageExecutionReceiptsForJobs } from "~/domains/image-processing/server/repo/execution-receipts";
import {
  imageJobDisplayStateSql,
  imageJobWaitingOn,
} from "~/domains/image-processing/server/repo/image-job-state";
import {
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import {
  imageJobRepositoryReadSchema,
  imageJobSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.imageJob.gen";
import { RAW_RETAINING_ANSWER_FEATURES } from "~/server/ai/policy/answer-raw";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam, textArrayParam } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import {
  device,
  deviceInstall,
  image,
  imageProcessingJob,
} from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { listReadValue } from "~/server/generic/list/repo/field-compiler";
import { listScaffold } from "~/server/generic/list/repo/list";
import { type ListReadOptions } from "~/server/generic/list/repo/list-projection";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

type ImageJobRow = typeof imageProcessingJob.$inferSelect;

type Facts = {
  chargedCost: number;
  standardCost: number;
  lastExecutor: string | null;
  deviceRan: boolean;
  state: RawImageJobOut["state"];
  storedState: string;
};

/**
 * Costs and latest execution receipts, loaded once for the page.
 *
 * An attempt costs the sum of its `AiUsage` calls. Jobs from before 2026-12-09
 * also stored that sum on an Answer, which outlives the raw calls; it counts
 * only for an attempt with no raw call left. Later jobs have no such copy, so
 * their cost reads zero once their calls roll up (14 days).
 */
const loadFacts = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, Facts>> => {
  if (ids.length === 0) return new Map();
  const receipts = imageExecutionReceiptsForJobs(ids);
  const result = await unwrapDb(db).execute<{
    id: string;
    charged: string | number | null;
    standard: string | number | null;
    executor: string | null;
    deviceRan: boolean;
    state: RawImageJobOut["state"];
    storedState: string;
  }>(sql`
    WITH page_receipts AS MATERIALIZED (
      SELECT id, "jobId", number, executor FROM ${receipts}
    ), attempt_usage AS MATERIALIZED (
      SELECT r."jobId" AS job_id, r.id AS attempt_id,
        sum(u."chargedCost") AS charged, sum(u."standardCost") AS standard
      FROM page_receipts r
      JOIN "AiUsage" u ON u."jobKind" = 'image_processing_attempt' AND u."jobId" = r.id::text
      GROUP BY r."jobId", r.id
    ), page_costs AS MATERIALIZED (
      SELECT job_id, sum(charged) AS charged, sum(standard) AS standard
      FROM (
        SELECT job_id, charged, standard FROM attempt_usage
        UNION ALL
        SELECT j.id, a."costMicros"/1000000.0::float8,
          coalesce((a.raw::jsonb->>'standardCostMicros')::bigint,a."costMicros")/1000000.0::float8
        FROM "ImageProcessingJob" j
        JOIN "Answer" a ON a."askId" = ANY(ARRAY[j."askId", j.id])
          AND a.feature = ANY(${textArrayParam(RAW_RETAINING_ANSWER_FEATURES)})
        WHERE j.id = ANY(${uuidArrayParam(ids)})
          AND NOT EXISTS (SELECT 1 FROM attempt_usage u WHERE u.attempt_id = a."claimToken")
      ) attempt_cost
      GROUP BY job_id
    )
    SELECT j.id, j.state AS "storedState", coalesce(cost.charged,0) AS charged,
      coalesce(cost.standard,0) AS standard,
      coalesce(
        (SELECT a.executor->>${"name"} FROM page_receipts a
          WHERE a."jobId" = j.id AND a.executor IS NOT NULL
          ORDER BY a.number DESC LIMIT 1),
        CASE WHEN (j.kind = ${imageProcessingJobKind.enum.describe_image} AND j."processorRevision" = ${IMAGE_DESCRIPTION_PROCESSOR_REVISION})
          OR (j.kind = ${imageProcessingJobKind.enum.identify_image} AND j."processorRevision" = ${IMAGE_IDENTIFICATION_PROCESSOR_REVISION})
          THEN 'AI Gateway' END
      ) AS executor,
      EXISTS (SELECT 1 FROM page_receipts a
        WHERE a."jobId" = j.id AND a.executor->>${"kind"} = ${"device"}) AS "deviceRan",
      ${imageJobDisplayStateSql("j")} AS state
    FROM "ImageProcessingJob" j
    LEFT JOIN page_costs cost ON cost.job_id = j.id
    WHERE j.id = ANY(${uuidArrayParam(ids)})
  `);
  return new Map(
    result.rows.map((row) => [
      row.id,
      {
        chargedCost: Number(row.charged ?? 0),
        standardCost: Number(row.standard ?? 0),
        lastExecutor: row.executor,
        deviceRan: row.deviceRan,
        state: row.state,
        storedState: row.storedState,
      },
    ]),
  );
};

type Execution = Pick<
  RawImageJobOut,
  "waitingOn" | "leaseDeviceId" | "leaseExpiresAt"
>;

/**
 * The Device (`DEV-` code) behind each held attempt. The attempt's executor names the
 * install (`executor.deviceId` is `Device.installationId`). Cloud attempts and
 * deleted installs have no Device and stay absent.
 */
const loadLeaseDevices = async (
  db: Database | DrizzleTransaction,
  heldAttempts: readonly { jobId: string; attemptId: string }[],
): Promise<
  Map<string, { name: string | null; device: DeviceShortcode | null }>
> => {
  if (heldAttempts.length === 0) return new Map();
  const receipts = imageExecutionReceiptsForJobs([
    ...new Set(heldAttempts.map((entry) => entry.jobId)),
  ]);
  const rows = await unwrapDb(db)
    .select({
      token: receipts.id,
      shortcode: device.shortcode,
      name: sql<string | null>`${receipts.executor}->>${"name"}`,
    })
    .from(receipts)
    .leftJoin(
      deviceInstall,
      and(
        eq(
          deviceInstall.installationId,
          sql`${receipts.executor}->>${"deviceId"}`,
        ),
        notDeleted(deviceInstall),
      ),
    )
    .leftJoin(
      device,
      and(eq(device.id, deviceInstall.deviceId), notDeleted(device)),
    )
    .where(
      inArray(
        receipts.id,
        heldAttempts.map((entry) => entry.attemptId),
      ),
    );
  return new Map(
    rows.map((row) => [
      row.token,
      {
        name: row.name,
        device: row.shortcode ? deviceShortcode.parse(row.shortcode) : null,
      },
    ]),
  );
};

const skipReasonFromResult = (result: ImageJobRow["result"]): string | null =>
  result &&
  typeof result === "object" &&
  "status" in result &&
  result.status === "skipped" &&
  "reason" in result &&
  typeof result.reason === "string" &&
  result.reason.length > 0
    ? result.reason
    : null;

/**
 * An executor's skip reason is stored as a code: on a job that retries it
 * (executor skips are failures now) or on one an older release ended as
 * skipped. The household reads what Apple decided, or that an older policy
 * skipped it. Stored diagnostics stay intact.
 */
const issueText = (row: ImageJobRow, deviceRan: boolean) => {
  const reason = row.lastError ?? skipReasonFromResult(row.result);
  switch (reason) {
    case "no_subject":
      return "Apple found no foreground subject.";
    case "attempts_exhausted":
      return "Image processing reached its retry limit.";
    case "requester_cancelled":
      return "The requesting Run was cancelled.";
    case "unsupported_format":
      return "Apple cannot process this image format.";
    case "not_suitable":
      return deviceRan
        ? "The image already has a transparent background."
        : "The previous cloud eligibility policy skipped subject lift. Queue missing processing to retry.";
    case "Image is attached only as label evidence":
      return "The previous label-only policy skipped subject lift. Queue missing processing to retry.";
    default:
      return reason;
  }
};

const imageJobRead = {
  media: true,
  references: {
    runId: { kind: "lookup", missing: "null", includeDeleted: true },
  },
  bindings: (bind) => {
    const images = bind.batch(({ db, rows }) =>
      lookupEntityReferences(
        db,
        "image",
        rows.map((row) => row.imageId),
        { includeDeleted: true },
      ),
    );
    const facts = bind.batch(({ db, rows }) =>
      loadFacts(
        db,
        rows.map((row) => row.id),
      ),
    );
    const execution = bind.batch(async (page) => {
      const { db, rows } = page;
      const loaded = await facts.load(page);
      const open = rows.filter(
        (row) => loaded.get(row.id)?.storedState === "pending",
      );
      if (!open.length) return new Map<string, Execution>();
      const now = new Date();
      const holders = await loadLeaseDevices(
        db,
        open.flatMap((row) =>
          row.leaseUntil && row.attemptId
            ? [{ jobId: row.id, attemptId: row.attemptId }]
            : [],
        ),
      );
      return new Map(
        open.map((row): [string, Execution] => {
          const holder =
            row.leaseUntil && row.attemptId
              ? (holders.get(row.attemptId) ?? null)
              : null;
          return [
            row.id,
            {
              waitingOn: describeWorkWaitingOn(
                imageJobWaitingOn(row, now, {
                  name: holder?.name ?? null,
                  deviceId: holder?.device ?? null,
                }),
              ),
              leaseDeviceId: holder?.device ?? null,
              leaseExpiresAt: row.leaseUntil,
            },
          ];
        }),
      );
    });
    return [
      execution.fields(
        rawImageJobOut.pick({
          waitingOn: true,
          leaseDeviceId: true,
          leaseExpiresAt: true,
        }),
        (row, loaded) =>
          loaded.get(row.id) ?? {
            waitingOn: null,
            leaseDeviceId: null,
            leaseExpiresAt: null,
          },
      ),
      images.fields(rawImageJobOut.pick({ imageId: true }), (row, loaded) => {
        const image = loaded.get(row.imageId);
        if (!image) throw new Error("Image job's Image reference is missing");
        return {
          imageId: image.id,
        };
      }),
      bind(rawImageJobOut.pick({ durationMs: true }), (row) => ({
        durationMs:
          row.completedAt && row.dispatchedAt
            ? Math.max(
                0,
                row.completedAt.getTime() - row.dispatchedAt.getTime(),
              )
            : null,
      })),
      facts.fields(
        rawImageJobOut.pick({
          chargedCost: true,
          standardCost: true,
          lastExecutor: true,
          lastError: true,
          state: true,
        }),
        (row, loaded) => {
          const fact = loaded.get(row.id);
          return {
            chargedCost: fact?.chargedCost ?? 0,
            standardCost: fact?.standardCost ?? 0,
            lastExecutor: fact?.lastExecutor ?? null,
            lastError: issueText(row, fact?.deviceRan ?? false),
            state: fact?.state ?? row.state,
          };
        },
      ),
    ];
  },
} satisfies ListReadOptions<ImageJobRow>;
const imageJobScaffold = listScaffold("imageJob", imageProcessingJob, {
  readSchema: imageJobRepositoryReadSchema,
  // Built per read: the derivation compares lease expiry with the read's time.
  derived: { state: listReadValue(() => imageJobDisplayStateSql()) },
  read: {
    ...imageJobRead,
    columns: {
      displayName: sql<string>`COALESCE(${JSON.stringify(ACTIVITY_KIND_LABEL)}::jsonb ->> ${outer(imageProcessingJob.kind)}, ${outer(imageProcessingJob.kind)}) || ' · ' || COALESCE((${related(
        image,
        (i) => eq(i.id, outer(imageProcessingJob.imageId)),
        { includeDeleted: true },
      ).value<string>(
        (i) => sql`COALESCE(${i.filename}, ${i.shortcode})`,
      )}), '')`,
    },
  },
});

export const imageJobRepository = defineRepository("imageJob", {
  schemas: imageJobSchemaBindings,
  scaffold: imageJobScaffold,
});
