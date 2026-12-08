import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, count, eq, inArray, like, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  image,
  imageProcessingEvent,
  imageProcessingJob,
} from "~/server/db/schema";
import { createTransparentDerivativeAndJob } from "~/server/domains/image-processing/repo/image-processing";
import { createUploadedImageRecord } from "~/server/domains/image/repo/image";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

describe("Execution retention", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;

  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  });
  afterEach(() => {
    setCfEnv(undefined);
  });

  const runRetention = async (db: import("~/server/db").Database) => {
    const { createKernel } = await import("~/server/kernel/kernel");
    const { defineModule } = await import("~/server/kernel/declare");
    const { runDispatchedPass, scheduleMachineryPass } =
      await import("~/server/kernel/api");
    const { retentionPass } = await import("./retention-pass");
    await scheduleMachineryPass(db, retentionPass, { memberRequested: true });
    const kernel = createKernel([
      defineModule({
        name: "synthetic.retention",
        entities: [],
        evidence: [],
        asks: [],
        reconcilers: [],
        passes: [retentionPass],
      }),
    ]);
    const step = async () => {
      const target = machinery
        .claimDuePasses()
        .find((item) => item.name === retentionPass.name);
      if (!target) return false;
      return runDispatchedPass(db, kernel.registry, target);
    };
    await step();
    return step;
  };

  const subjectLift = async () => {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "object.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    const hash = "e".repeat(64);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, row.id));
    const scheduled = await createTransparentDerivativeAndJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      sourceContentHash: hash,
      key: `pending/${crypto.randomUUID()}.png`,
    });
    if (!scheduled) throw new Error("Expected persisted image work");
    return scheduled.jobId;
  };

  it("advances past a protected page and prunes a superseded receipt on the next page", async () => {
    const jobId = await subjectLift();
    const db = getDb(ctx.db);
    await db
      .update(imageProcessingJob)
      .set({ state: "ready" })
      .where(eq(imageProcessingJob.id, jobId));

    const occurredAt = "2020-01-01T00:00:00.000001Z";
    const attemptId = crypto.randomUUID();
    const pageSize = 500;
    await db.execute(sql`
      INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, details, "occurredAt")
      SELECT ${jobId}::uuid, 'protected:' || n, 'execution.receipt',
        jsonb_build_object('id', gen_random_uuid()), ${occurredAt}::timestamp
      FROM generate_series(1, ${pageSize}::integer) AS n
      UNION ALL
      SELECT ${jobId}::uuid, 'receipt:1', 'execution.receipt',
        jsonb_build_object('id', ${attemptId}::uuid), ${occurredAt}::timestamp + interval '1 microsecond'
      UNION ALL
      SELECT ${jobId}::uuid, 'receipt:2', 'execution.receipt',
        jsonb_build_object('id', ${attemptId}::uuid), now()::timestamp`);

    const receiptKeys = async () =>
      (
        await db
          .select({ key: imageProcessingEvent.eventKey })
          .from(imageProcessingEvent)
          .where(
            and(
              eq(imageProcessingEvent.jobId, jobId),
              inArray(imageProcessingEvent.eventKey, [
                "receipt:1",
                "receipt:2",
              ]),
            ),
          )
          .orderBy(imageProcessingEvent.eventKey)
      ).map((row) => row.key);
    const runNext = await runRetention(ctx.db);
    expect(await receiptKeys()).toEqual(["receipt:1", "receipt:2"]);
    const [protectedRows] = await db
      .select({ total: count() })
      .from(imageProcessingEvent)
      .where(
        and(
          eq(imageProcessingEvent.jobId, jobId),
          like(imageProcessingEvent.eventKey, "protected:%"),
        ),
      );
    expect(protectedRows?.total).toBe(pageSize);
    const first = await machinery.getScheduledPass("retention");
    expect(first?.cursor).toMatchObject({ occurredAt });
    expect(await runNext()).toBe(true);
    expect(await receiptKeys()).toEqual(["receipt:2"]);
    const last = await machinery.getScheduledPass("retention");
    expect(last?.state).toBe("idle");
    expect(last?.cursor).toBeNull();
    expect(await runNext()).toBe(false);
  });
});
