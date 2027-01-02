import {
  dataQuality,
  type DataQualityBlankReason,
  type DataQualityScoreBand,
  type DataQualityStatus,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { withFieldEnvelopes } from "@cubby/schemas/field-envelope";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
} from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import { and, eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { entityRecordCompleteSql } from "~/domains/observability/server/repo/cohorts";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  decision,
  emailPurchaseLink,
  entityAttachment,
  expense,
  imageProcessingJob,
  orderMail,
  photoRunImage,
  product,
  purchase,
  qualitySnapshot,
  run,
  runOperation,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  sourceOrderObservation,
} from "~/server/db/schema";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { publicFieldEnvelopeRow } from "~/server/generic/derived/repo/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { requireActor } from "~/server/http/request-context";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { storedEntryFor } from "./entry";
import { loadDataQualities, loadQualityBreakdown } from "./hydrate";
import { scoreBandSql, scoreSql, statusSql } from "./sql";
import { qualityDirtyExistsSql } from "./stored";

describe("checklist 100/100 rules: TS, SQL, and live DB verification parity", () => {
  const ctx = withTestDb();

  async function seedMemberParty() {
    return insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
  }

  async function readParity<E extends ScoredEntity>(entity: E, id: string) {
    await publishQualityFixtures(ctx.db, entity);
    const entry = storedEntryFor(entity);
    const table = entry.table;
    const brandedId = parseEntityId(entity, id) as EntityId<E>;
    const [storedMap, liveMap, sqlRows] = await Promise.all([
      loadDataQualities(ctx.db, entity, [brandedId], "stored"),
      loadDataQualities(ctx.db, entity, [brandedId], "live"),
      unwrapDb(ctx.db).execute<{
        score: number | null;
        status: DataQualityStatus;
        band: DataQualityScoreBand | null;
        cohortComplete: boolean;
      }>(sql`
        SELECT
          ${scoreSql(entity, table)} AS score,
          ${statusSql(entity, table)} AS status,
          ${scoreBandSql(entity, table)} AS band,
          ${entityRecordCompleteSql(entity, sql`q.checks`, sql`'{}'::jsonb`)} AS "cohortComplete"
        FROM ${table}
        LEFT JOIN ${qualitySnapshot} q
          ON q."entityId" = ${table.id}
         AND q.kind = ${entity}
         AND q."rulesVersion" = ${entry.rulesVersion}
        WHERE ${table.id} = ${id}::uuid
      `),
    ]);
    const stored = storedMap.get(brandedId)!;
    const live = liveMap.get(brandedId)!;
    return {
      stored: {
        score: stored.score,
        status: stored.status,
        blankReason: stored.blankReason ?? null,
      },
      live: {
        score: live.score,
        status: live.status,
        blankReason: live.blankReason ?? null,
      },
      sqlRow: sqlRows.rows[0]!,
    };
  }

  function parityOf(expected: {
    score: number | null;
    status: DataQualityStatus;
    band: DataQualityScoreBand | null;
    blankReason: DataQualityBlankReason | null;
  }) {
    const hydrated = {
      score: expected.score,
      status: expected.status,
      blankReason: expected.blankReason,
    };
    return {
      stored: hydrated,
      live: hydrated,
      sqlRow: {
        score: expected.score,
        status: expected.status,
        band: expected.band,
        cohortComplete: expected.score === 100,
      },
    };
  }

  it("scores problem-only system types 100 when clean and blank when unapplicable or broken", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const createdCat = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Clean System Category",
          itemizationExpectation: "required",
          productExpectation: "not_expected",
        },
      }),
    );
    if (createdCat.action !== "create") throw new Error("Expected create");
    const catId = await resolveOrThrow(
      ctx.db,
      "spendingCategory",
      createdCat.item.id,
    );
    expect(await readParity("spendingCategory", catId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );

    const brokenCat = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Open Defect Category",
          itemizationExpectation: "unknown",
          productExpectation: "not_expected",
        },
      }),
    );
    if (brokenCat.action !== "create") throw new Error("Expected create");
    const brokenCatId = await resolveOrThrow(
      ctx.db,
      "spendingCategory",
      brokenCat.item.id,
    );
    expect(await readParity("spendingCategory", brokenCatId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // Non-member LedgerParty has no applicable checks -> blank (nothing_to_check).
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Guest Party",
      kind: "guest",
    });
    expect(await readParity("ledgerParty", otherParty.id)).toEqual(
      parityOf({
        score: null,
        status: "not_assessed",
        band: null,
        blankReason: "nothing_to_check",
      }),
    );
  });

  it("keeps unfinished and superseded ImageJobs blank and scores finished clean ImageJobs 100", async () => {
    let jobSeq = 0;
    const makeJob = async (
      overrides: Partial<typeof imageProcessingJob.$inferInsert>,
    ) => {
      jobSeq += 1;
      const hash = String(jobSeq).padStart(64, "a");
      const img = await insertWithShortcode(ctx.db, "image", {
        key: `syn/job-${jobSeq}.jpg`,
        filename: `syn-job-${jobSeq}.jpg`,
        status: "UPLOADED",
        sha256: hash,
        contentType: "image/jpeg",
        size: 1024,
      });
      const row = await insertWithShortcode(ctx.db, "imageJob", {
        imageId: img.id,
        kind: "describe_image",
        lane: "cloud",
        state: "pending",
        sourceContentHash: hash,
        processorRevision: 1,
        ...overrides,
      });
      return row.id;
    };

    const pendingId = await makeJob({ state: "pending" });
    const waitingDeviceId = await makeJob({
      state: "waiting_for_device",
      lane: "device",
      kind: "subject_lift",
    });
    const leasedId = await makeJob({ state: "leased", kind: "identify_image" });
    const supersededFailedId = await makeJob({
      state: "failed",
      processorRevision: 2,
      supersededAt: new Date("2026-12-01T00:00:00Z"),
    });
    const readyId = await makeJob({
      state: "ready",
      processorRevision: 3,
    });
    const explainedSkipId = await makeJob({
      state: "skipped",
      processorRevision: 4,
      result: { reason: "Synthetic non-product photo" },
    });
    const unexplainedSkipId = await makeJob({
      state: "skipped",
      processorRevision: 5,
    });
    const failedId = await makeJob({
      state: "failed",
      processorRevision: 6,
      lastError: "Synthetic timeout",
    });

    for (const id of [
      pendingId,
      waitingDeviceId,
      leasedId,
      supersededFailedId,
    ]) {
      expect(await readParity("imageJob", id)).toEqual(
        parityOf({
          score: null,
          status: "not_assessed",
          band: null,
          blankReason: "waiting",
        }),
      );
    }
    for (const id of [readyId, explainedSkipId]) {
      expect(await readParity("imageJob", id)).toEqual(
        parityOf({
          score: 100,
          status: "complete",
          band: "complete",
          blankReason: null,
        }),
      );
    }
    for (const id of [unexplainedSkipId, failedId]) {
      expect(await readParity("imageJob", id)).toEqual(
        parityOf({
          score: null,
          status: "defect",
          band: "defect",
          blankReason: "failed",
        }),
      );
    }
  });

  it("refuses 100 for failed, stuck, cancelled, waiting, running, needs-review, unchecked, and old Runs", async () => {
    const member = await seedMemberParty();
    const db = unwrapDb(ctx.db);
    const started = new Date("2026-12-01T10:00:00Z");
    const ended = new Date("2026-12-01T10:05:00Z");
    const makeRun = async (
      values: Partial<typeof run.$inferInsert> & {
        purpose: NonNullable<(typeof run.$inferInsert)["purpose"]>;
      },
    ) => {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose: values.purpose,
        trigger: "manual",
        status: values.status === "completed" ? "completed" : "running",
        ledgerPartyId: member.id,
        clientKey: `syn-non100:${crypto.randomUUID()}`,
      });
      await db
        .update(run)
        .set({
          startedAt: started,
          ...values,
        })
        .where(eq(run.id, id));
      return id;
    };

    const failedId = await makeRun({
      purpose: "file_import",
      status: "failed",
      endedAt: ended,
    });
    const dispatchFailedId = await makeRun({
      purpose: "mail_import",
      status: "dispatch_failed",
      endedAt: ended,
    });
    const stuckRunningId = await makeRun({
      purpose: "mail_import",
      status: "running",
      endedAt: null,
      heartbeatAt: new Date("2026-11-01T00:00:00Z"),
    });
    const cancelledId = await makeRun({
      purpose: "photo_inventory",
      status: "cancelled",
      endedAt: ended,
    });
    const pausedSourceId = await makeRun({
      purpose: "mail_import",
      status: "paused_offline",
      endedAt: null,
    });
    const scheduledWaitId = await makeRun({
      purpose: "mail_import",
      status: "running",
      endedAt: null,
      progress: {
        attempt: 1,
        waitingUntil: "2027-01-02T15:00:00.000Z",
      },
    });
    const quietHoursRoutineId = await makeRun({
      purpose: "mail_import",
      status: "running",
      routine: true,
      endedAt: null,
    });
    const needsReviewId = await makeRun({
      purpose: "purchase_repair",
      status: "needs_review",
      endedAt: ended,
    });
    const uncheckedPurposeId = await makeRun({
      purpose: "account_sync",
      status: "completed",
      endedAt: ended,
    });
    const oldCheckedNoTargetsId = await makeRun({
      purpose: "mail_import",
      status: "completed",
      endedAt: ended,
    });

    for (const id of [failedId, dispatchFailedId, stuckRunningId]) {
      expect(await readParity("run", id)).toEqual(
        parityOf({
          score: null,
          status: "not_assessed",
          band: null,
          blankReason: "failed",
        }),
      );
    }
    for (const id of [
      pausedSourceId,
      scheduledWaitId,
      quietHoursRoutineId,
      needsReviewId,
    ]) {
      expect(await readParity("run", id)).toEqual(
        parityOf({
          score: null,
          status: "not_assessed",
          band: null,
          blankReason: "waiting",
        }),
      );
    }
    for (const id of [cancelledId, uncheckedPurposeId, oldCheckedNoTargetsId]) {
      expect(await readParity("run", id)).toEqual(
        parityOf({
          score: null,
          status: "not_assessed",
          band: null,
          blankReason: "not_checked",
        }),
      );
    }

    // Failed mail_import Run reports semantic blankReason ("failed") and
    // blankSummary ("Failed · 4 of 5 saved"), excluding needs-member emails.
    const partialMailSources: Array<{ orderMailId: string; checksum: string }> =
      [];
    const partialEmails: Array<{ id: string; checksum: string }> = [];
    for (let i = 0; i < 5; i++) {
      const checksum = String(i + 1).repeat(64);
      const [om] = await db
        .insert(orderMail)
        .values({ ledgerPartyId: member.id, rawChecksum: checksum })
        .returning({ id: orderMail.id });
      const em = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: member.id,
        orderMailId: om!.id,
        mailboxId: "syn-partial-mailbox",
        checksum,
        messageId: `<syn-partial-${i}@example.test>`,
        subject: `Synthetic Partial Mail ${i}`,
        sender: "orders@example.test",
        receivedAt: started,
        status: i < 4 ? "completed" : "unsettled",
      });
      partialMailSources.push({ orderMailId: om!.id, checksum });
      partialEmails.push({ id: em.id, checksum });
    }
    const partialFailedRunId = await makeRun({
      purpose: "mail_import",
      status: "failed",
      endedAt: ended,
      input: { kind: "mail_research", sources: partialMailSources },
    });
    for (let i = 0; i < 5; i++) {
      const em = partialEmails[i]!;
      const judgment =
        i < 4
          ? { kind: "unrelated", reason: "Synthetic newsletter" }
          : {
              kind: "unresolved",
              reason: "Needs member confirmation",
              category: "ambiguous",
              waitingOn: null,
            };
      await db.insert(runOperation).values({
        runId: partialFailedRunId,
        operationId: `partial-outcome:${em.id}`,
        kind: "target_outcome",
        state: "completed",
        inputFingerprint: em.checksum,
        startedAt: started,
        completedAt: ended,
        result: {
          mailOutcome: {
            id: crypto.randomUUID(),
            judgment,
            producer: null,
            checksum: em.checksum,
            fingerprint: null,
            createdAt: ended.toISOString(),
          },
          ...runTargetOutcomeReceipt.parse({
            target: {
              entityKind: "email",
              entityId: em.id,
              workKey: `partial-${i}`,
              state: i < 4 ? "completed" : "unresolved",
              outcome: i < 4 ? "verified" : "ambiguous",
              warning: i < 4 ? null : "Needs member confirmation",
              diff: null,
              completedAt: ended.toISOString(),
              targetFingerprint: em.checksum,
            },
          }),
        },
      });
    }
    await publishQualityFixtures(ctx.db, "run");
    const partialRunRow = (
      await db
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, partialFailedRunId))
    )[0]!;
    const brandedPartialId = parseEntityId("run", partialFailedRunId);
    const [storedPartial, livePartial, breakdownPartial] = await Promise.all([
      loadDataQualities(ctx.db, "run", [brandedPartialId], "stored"),
      loadDataQualities(ctx.db, "run", [brandedPartialId], "live"),
      loadQualityBreakdown(ctx.db, "run", partialRunRow.shortcode),
    ]);
    for (const q of [
      storedPartial.get(brandedPartialId)!,
      livePartial.get(brandedPartialId)!,
      breakdownPartial,
    ]) {
      expect(q).toMatchObject({
        score: null,
        status: "not_assessed",
        blankReason: "failed",
        blankSummary: "Failed · 4 of 5 saved",
      });
    }
    expect(breakdownPartial.summary).toBe("Failed · 4 of 5 saved");

    // Missing or outdated QualitySnapshot on a partly-saved failed Run must still
    // preserve the computed lifecycle blankReason and saved-count blankSummary.
    await db
      .delete(qualitySnapshot)
      .where(eq(qualitySnapshot.entityId, partialFailedRunId));
    const missingSnapshotPartial = (
      await loadDataQualities(ctx.db, "run", [brandedPartialId], "stored")
    ).get(brandedPartialId)!;
    expect(missingSnapshotPartial).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "failed",
      blankSummary: "Failed · 4 of 5 saved",
    });

    await db.insert(qualitySnapshot).values({
      entityId: partialFailedRunId,
      kind: "run",
      rulesVersion: storedEntryFor("run").rulesVersion - 1,
      checks: {
        run_attribution: "pass",
        run_timeline: "pass",
        run_target_outcomes: "pass",
      },
      computedAt: new Date("2026-12-01T00:00:00Z"),
    });
    const outdatedSnapshotPartial = (
      await loadDataQualities(ctx.db, "run", [brandedPartialId], "stored")
    ).get(brandedPartialId)!;
    expect(outdatedSnapshotPartial).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "failed",
      blankSummary: "Failed · 4 of 5 saved",
    });

    // A photo_inventory Run with an old heartbeat but active cloud describe_image
    // work is progressing, NOT stalled (matches runStalledSql in run-rollup.ts).
    const activePhotoHash = "7".repeat(64);
    const activePhotoImg = await insertWithShortcode(ctx.db, "image", {
      key: "syn/active-photo-progress.jpg",
      filename: "syn-active-photo-progress.jpg",
      status: "UPLOADED",
      sha256: activePhotoHash,
      contentType: "image/jpeg",
      size: 1024,
    });
    const activePhotoRunId = await makeRun({
      purpose: "photo_inventory",
      status: "running",
      endedAt: null,
      heartbeatAt: new Date("2026-11-01T00:00:00Z"),
    });
    await db.insert(photoRunImage).values({
      runId: activePhotoRunId,
      imageId: activePhotoImg.id,
      workKey: "photo-active-1",
      state: "pending",
      targetFingerprint: activePhotoHash,
    });
    await insertWithShortcode(ctx.db, "imageJob", {
      imageId: activePhotoImg.id,
      kind: "describe_image",
      lane: "cloud",
      state: "pending",
      sourceContentHash: activePhotoHash,
      processorRevision: 1,
      leaseUntil: new Date(Date.now() + 10 * 60_000),
    });
    expect(await readParity("run", activePhotoRunId)).toEqual(
      parityOf({
        score: null,
        status: "not_assessed",
        band: null,
        blankReason: "waiting",
      }),
    );
    const activePhotoRow = (
      await db
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, activePhotoRunId))
    )[0]!;
    const activePhotoBreakdown = await loadQualityBreakdown(
      ctx.db,
      "run",
      activePhotoRow.shortcode,
    );
    expect(activePhotoBreakdown.blankReason).toBe("waiting");
    expect(activePhotoBreakdown.blankSummary).not.toContain("Stalled");
  });

  it("never lets an older rulesVersion snapshot promote a queued ImageJob or old Run to 100", async () => {
    const member = await seedMemberParty();
    const db = unwrapDb(ctx.db);
    const hash = "9".repeat(64);
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "syn/old-ver.jpg",
      filename: "syn-old-ver.jpg",
      status: "UPLOADED",
      sha256: hash,
      contentType: "image/jpeg",
      size: 512,
    });
    const pendingJob = await insertWithShortcode(ctx.db, "imageJob", {
      imageId: img.id,
      kind: "describe_image",
      lane: "cloud",
      state: "pending",
      sourceContentHash: hash,
      processorRevision: 1,
    });
    const oldJobVersion = storedEntryFor("imageJob").rulesVersion - 1;
    await db
      .insert(qualitySnapshot)
      .values({
        entityId: pendingJob.id,
        kind: "imageJob",
        rulesVersion: oldJobVersion,
        checks: {
          image_job_failed: "pass",
          image_job_unexplained_skip: "pass",
        },
        computedAt: new Date("2026-12-01T00:00:00Z"),
      })
      .onConflictDoNothing();

    const oldRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-old-ver:${crypto.randomUUID()}`,
    });
    const oldRunRow = (
      await db
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, oldRunId))
    )[0]!;
    const oldRunVersion = storedEntryFor("run").rulesVersion - 1;
    await db
      .insert(qualitySnapshot)
      .values({
        entityId: oldRunId,
        kind: "run",
        rulesVersion: oldRunVersion,
        checks: {
          run_attribution: "pass",
          run_timeline: "pass",
          run_target_outcomes: "pass",
        },
        computedAt: new Date("2026-12-01T00:00:00Z"),
      })
      .onConflictDoNothing();

    const storedJob = (
      await loadDataQualities(
        ctx.db,
        "imageJob",
        [parseEntityId("imageJob", pendingJob.id)],
        "stored",
      )
    ).get(parseEntityId("imageJob", pendingJob.id))!;
    const storedRun = (
      await loadDataQualities(
        ctx.db,
        "run",
        [parseEntityId("run", oldRunId)],
        "stored",
      )
    ).get(parseEntityId("run", oldRunId))!;
    expect(storedJob).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "not_checked",
    });
    expect(storedRun).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "not_checked",
    });

    const envelopeSchema = withFieldEnvelopes(
      z.object({ id: z.string(), dataQuality }),
      { dataQuality: null },
    );
    const jobEnvelope = publicFieldEnvelopeRow(
      envelopeSchema,
      "imageJob",
      { id: pendingJob.shortcode, dataQuality: storedJob },
      {
        raw: {},
        stored: new Map([
          [
            "dataQuality",
            {
              resultExists: true,
              stale: false,
              computedAt: "2026-12-01T00:00:00Z",
              value: {
                rulesVersion: oldJobVersion,
                checks: {
                  image_job_failed: "pass",
                  image_job_unexplained_skip: "pass",
                },
              },
              decision: {
                outcome: { kind: "value", value: {} },
                provenance: { kind: "computed" },
              },
            },
          ],
        ]),
      },
    );
    const runEnvelope = publicFieldEnvelopeRow(
      envelopeSchema,
      "run",
      { id: oldRunRow.shortcode, dataQuality: storedRun },
      {
        raw: {},
        stored: new Map([
          [
            "dataQuality",
            {
              resultExists: true,
              stale: false,
              computedAt: "2026-12-01T00:00:00Z",
              value: {
                rulesVersion: oldRunVersion,
                checks: {
                  run_attribution: "pass",
                  run_timeline: "pass",
                  run_target_outcomes: "pass",
                },
              },
              decision: {
                outcome: { kind: "value", value: {} },
                provenance: { kind: "computed" },
              },
            },
          ],
        ]),
      },
    );
    expect(jobEnvelope.fields.dataQuality.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      decision: {
        outcome: {
          kind: "value",
          value: {
            score: null,
            status: "not_assessed",
            blankReason: "not_checked",
          },
        },
      },
    });
    expect(runEnvelope.fields.dataQuality.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      decision: {
        outcome: {
          kind: "value",
          value: {
            score: null,
            status: "not_assessed",
            blankReason: "not_checked",
          },
        },
      },
    });
  });

  it("verifies saved results against live DB records for all 6 checked Run purposes and goes blank when one saved result breaks", async () => {
    const member = await seedMemberParty();
    const db = unwrapDb(ctx.db);
    const now = new Date("2026-12-10T12:00:00Z");
    const started = new Date("2026-12-10T11:55:00Z");

    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Run Check Vendor",
    );
    const v = await readVendorById(ctx.db, vendorId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Run Check Project",
      defaultTrade: "building",
    });
    const makePurchase = (orderId: string) =>
      createRepoEntity(ctx, "purchase", {
        vendorId: v.id,
        defaultProjectId: project.id,
        date: "2026-12-01",
        orderId,
        statedTotal: 40,
      });
    const makeCompletedRun = async (
      purpose:
        | "mail_import"
        | "file_import"
        | "purchase_repair"
        | "purchase_validation"
        | "product_enrichment"
        | "photo_inventory",
    ) => {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose,
        trigger: "manual",
        status: "completed",
        ledgerPartyId: member.id,
        clientKey: `syn-checked:${purpose}:${crypto.randomUUID()}`,
      });
      await db
        .update(run)
        .set({ startedAt: started, endedAt: now, status: "completed" })
        .where(eq(run.id, id));
      return id;
    };

    // 1. mail_import: admitted orderMailId roster -> Email.id + imported lines + exact Purchase + linked Purchase.
    const mailChecksum = "b".repeat(64);
    const [mailOrderRow] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: member.id, rawChecksum: mailChecksum })
      .returning({ id: orderMail.id });
    const mailRunId = await makeCompletedRun("mail_import");
    await db
      .update(run)
      .set({
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: mailOrderRow!.id, checksum: mailChecksum }],
        },
      })
      .where(eq(run.id, mailRunId));
    const mailPurchase = await makePurchase("SYN-MAIL-1");
    const unrelatedMailPurchase = await makePurchase("SYN-MAIL-OTHER");
    const mailPurchaseId = parseEntityId("purchase", mailPurchase.entityId);
    const mailExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: mailPurchaseId,
      name: "Synthetic Mail Item",
      date: "2026-12-01",
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      cost: 4000n,
    });
    const mailRow = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      orderMailId: mailOrderRow!.id,
      mailboxId: "syn-mailbox",
      checksum: mailChecksum,
      messageId: "<syn-mail-1@example.test>",
      subject: "Synthetic Order Receipt",
      sender: "orders@example.test",
      receivedAt: started,
      status: "completed",
    });
    await db.insert(emailPurchaseLink).values([
      {
        emailId: mailRow.id,
        purchaseId: mailPurchaseId,
        kind: "accepted",
      },
      {
        emailId: mailRow.id,
        purchaseId: parseEntityId("purchase", unrelatedMailPurchase.entityId),
        kind: "accepted",
      },
    ]);
    await db.insert(sourceOrderObservation).values({
      orderKey: "order:syn-mail-1",
      ledgerPartyId: member.id,
      emailId: mailRow.id,
      sourceKind: "email",
      sourceExternalKey: mailRow.id,
      purchaseId: mailPurchaseId,
      vendorId: parseEntityId("vendor", vendorId),
      runId: mailRunId,
      checksum: mailChecksum,
      extraction: { status: "extracted" } as never,
      productBindings: [],
      contentFingerprint: mailChecksum,
    });
    await db.insert(runOperation).values({
      runId: mailRunId,
      operationId: `mail-outcome:${mailRow.id}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: mailChecksum,
      startedAt: started,
      completedAt: now,
      result: {
        mailOutcome: {
          id: crypto.randomUUID(),
          judgment: {
            kind: "imported",
            lines: [{ name: "Synthetic Mail Item", cost: 40 }],
            total: 40,
          },
          producer: null,
          checksum: mailChecksum,
          fingerprint: null,
          createdAt: now.toISOString(),
        },
        ...runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "email",
            entityId: mailRow.id,
            workKey: "msg-1",
            state: "completed",
            outcome: "verified",
            warning: null,
            diff: null,
            completedAt: now.toISOString(),
            targetFingerprint: mailChecksum,
          },
        }),
      },
    });
    expect(await readParity("run", mailRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Altering the imported Expense line breaks verification even while the Purchase survives.
    await db
      .update(expense)
      .set({ cost: 3500n })
      .where(eq(expense.id, mailExpense.id));
    expect(await readParity("run", mailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore Expense, then mutate the original Purchase's orderId while expenses
    // still match -> must fail verification (Blocker #3a).
    await db
      .update(expense)
      .set({ cost: 4000n })
      .where(eq(expense.id, mailExpense.id));
    await db
      .update(purchase)
      .set({ orderId: "SYN-MAIL-CHANGED" })
      .where(eq(purchase.id, mailPurchaseId));
    expect(await readParity("run", mailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore orderId, then delete the exact imported Purchase while an unrelated Purchase link survives.
    await db
      .update(purchase)
      .set({ orderId: "SYN-MAIL-1", deletedAt: now })
      .where(eq(purchase.id, mailPurchaseId));
    expect(await readParity("run", mailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 1b. mail_import linked judgment: verifies the exact named Purchase (orderId + vendor), not any link.
    const linkedChecksum = "a".repeat(64);
    const [linkedOrderMail] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: member.id, rawChecksum: linkedChecksum })
      .returning({ id: orderMail.id });
    const linkedMailRunId = await makeCompletedRun("mail_import");
    await db
      .update(run)
      .set({
        input: {
          kind: "mail_research",
          sources: [
            { orderMailId: linkedOrderMail!.id, checksum: linkedChecksum },
          ],
        },
      })
      .where(eq(run.id, linkedMailRunId));
    const linkedPurchase = await makePurchase("SYN-LINK-1");
    const linkedPurchaseId = parseEntityId("purchase", linkedPurchase.entityId);
    const linkedMailRow = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      orderMailId: linkedOrderMail!.id,
      mailboxId: "syn-mailbox",
      checksum: linkedChecksum,
      messageId: "<syn-mail-link@example.test>",
      subject: "Synthetic Shipping Update",
      sender: "orders@example.test",
      receivedAt: started,
      status: "completed",
    });
    await db.insert(emailPurchaseLink).values([
      {
        emailId: linkedMailRow.id,
        purchaseId: linkedPurchaseId,
        kind: "linked",
      },
      {
        emailId: linkedMailRow.id,
        purchaseId: parseEntityId("purchase", unrelatedMailPurchase.entityId),
        kind: "linked",
      },
    ]);
    await db.insert(runOperation).values({
      runId: linkedMailRunId,
      operationId: `mail-outcome:${linkedMailRow.id}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: linkedChecksum,
      startedAt: started,
      completedAt: now,
      result: {
        mailOutcome: {
          id: crypto.randomUUID(),
          judgment: {
            kind: "linked",
            event: "shipped",
            purchases: [{ orderId: "SYN-LINK-1", vendor: v.name }],
          },
          producer: null,
          checksum: linkedChecksum,
          fingerprint: null,
          createdAt: now.toISOString(),
        },
        ...runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "email",
            entityId: linkedMailRow.id,
            workKey: "msg-link-1",
            state: "completed",
            outcome: "verified",
            warning: null,
            diff: null,
            completedAt: now.toISOString(),
            targetFingerprint: linkedChecksum,
          },
        }),
      },
    });
    expect(await readParity("run", linkedMailRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    await db
      .update(purchase)
      .set({ orderId: "SYN-LINK-RENAMED" })
      .where(eq(purchase.id, linkedPurchaseId));
    expect(await readParity("run", linkedMailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 1c. mail_import linked shipment: requires live mail/Shipment relationship,
    // not merely that the Shipment row still exists (Blocker #3b).
    const shipMailChecksum = "8".repeat(64);
    const [shipOrderMail] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: member.id, rawChecksum: shipMailChecksum })
      .returning({ id: orderMail.id });
    const shipMailRunId = await makeCompletedRun("mail_import");
    await db
      .update(run)
      .set({
        input: {
          kind: "mail_research",
          sources: [
            { orderMailId: shipOrderMail!.id, checksum: shipMailChecksum },
          ],
        },
      })
      .where(eq(run.id, shipMailRunId));
    const shipMailRow = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      orderMailId: shipOrderMail!.id,
      mailboxId: "syn-mailbox",
      checksum: shipMailChecksum,
      messageId: "<syn-mail-ship@example.test>",
      subject: "Synthetic Carrier Notice",
      sender: "carrier@example.test",
      receivedAt: started,
      status: "completed",
    });
    const linkedShipRow = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic Linked Parcel",
      purpose: "incoming",
      purchaseAssociationReviewed: true,
    });
    const [shipCapture] = await db
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `email:${shipMailRow.id}`,
        checksum: shipMailChecksum,
        emailId: shipMailRow.id,
        actorUserId: ctx.actor.userId,
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", shipMailRow.shortcode),
          checksum: shipMailChecksum,
        },
      })
      .returning();
    const [shipPkg] = await db
      .insert(shipmentSourcePackage)
      .values({
        sourceKey: `email:${shipMailRow.id}`,
        packageKey: `pkg-${linkedShipRow.id}`,
        shipmentId: linkedShipRow.id,
      })
      .returning();
    const [shipObs] = await db
      .insert(shipmentObservation)
      .values({
        shipmentId: linkedShipRow.id,
        sourceCaptureId: shipCapture!.id,
        sourceKey: `email:${shipMailRow.id}`,
        sourcePackageId: shipPkg!.id,
        occurrenceKey: "occ-linked-ship-1",
        fingerprint: `fp-${linkedShipRow.id}-1`,
        firstSeenAt: started,
        lastSeenAt: now,
        event: {
          sourceEventKey: null,
          kind: "in_transit",
          time: { kind: "date", value: "2026-12-03" },
          timeBasis: "stated_event",
          rawStatus: "in_transit",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: null,
        },
      })
      .returning();
    await db.insert(shipmentObservationCapture).values({
      observationId: shipObs!.id,
      captureId: shipCapture!.id,
      firstSeenAt: started,
      lastSeenAt: now,
    });
    await db.insert(runOperation).values({
      runId: shipMailRunId,
      operationId: `mail-outcome:${shipMailRow.id}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: shipMailChecksum,
      startedAt: started,
      completedAt: now,
      result: {
        mailOutcome: {
          id: crypto.randomUUID(),
          judgment: {
            kind: "linked",
            event: "shipment",
            shipmentId: linkedShipRow.shortcode,
            purchases: [],
          },
          producer: null,
          checksum: shipMailChecksum,
          fingerprint: null,
          createdAt: now.toISOString(),
        },
        ...runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "email",
            entityId: shipMailRow.id,
            workKey: "msg-ship-1",
            state: "completed",
            outcome: "verified",
            warning: null,
            diff: null,
            completedAt: now.toISOString(),
            targetFingerprint: shipMailChecksum,
          },
        }),
      },
    });
    expect(await readParity("run", shipMailRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Removing the mail/Shipment link while the Shipment row still exists drops from 100 to blank.
    await db
      .update(shipmentSourceCapture)
      .set({ emailId: null })
      .where(eq(shipmentSourceCapture.id, shipCapture!.id));
    expect(await readParity("run", shipMailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 2. file_import: commit_purchase_import verifies exact imported lines/costs/orderId + SourceOrderObservation (Blocker #4a).
    const fileRunId = await makeCompletedRun("file_import");
    const filePurchase = await makePurchase("SYN-FILE-1");
    const filePurchaseId = parseEntityId("purchase", filePurchase.entityId);
    const fileExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: filePurchaseId,
      name: "Synthetic File Item",
      date: "2026-12-01",
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      cost: 4000n,
    });
    const [fileObs] = await db
      .insert(sourceOrderObservation)
      .values({
        orderKey: "order:syn-file-1",
        ledgerPartyId: member.id,
        sourceKind: "file",
        sourceExternalKey: "syn-file-1.csv",
        purchaseId: filePurchaseId,
        vendorId: parseEntityId("vendor", vendorId),
        runId: fileRunId,
        checksum: "c".repeat(64),
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: "SYN-FILE-1",
            orderedAt: "2026-12-01",
            merchant: v.name,
            currency: "USD",
            printedGrandTotal: 40,
            lines: [
              {
                title: "Synthetic File Item",
                amount: 40,
                lineKind: "principal",
              },
            ],
            payments: [],
          },
        }),
        productBindings: [],
        contentFingerprint: "c".repeat(64),
      })
      .returning({ id: sourceOrderObservation.id });
    await db.insert(runOperation).values({
      runId: fileRunId,
      operationId: "commit:syn-file-1",
      kind: "commit_purchase_import",
      state: "completed",
      inputFingerprint: "c".repeat(64),
      startedAt: started,
      completedAt: now,
      result: {
        items: [
          {
            stableOrderId: "syn-file-1",
            outcome: "created",
            purchaseId: filePurchase.output.id,
            findingCount: 0,
          },
        ],
      },
    });
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Editing the imported Expense cost must NOT keep 100.
    await db
      .update(expense)
      .set({ cost: 2500n })
      .where(eq(expense.id, fileExpense.id));
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Replacing the imported Expense with an unrelated Expense at the same cost must NOT keep 100.
    await db
      .update(expense)
      .set({ cost: 4000n, name: "Unrelated Replacement Item" })
      .where(eq(expense.id, fileExpense.id));
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore name, then delete imported Expense -> fails.
    await db
      .update(expense)
      .set({ name: "Synthetic File Item", deletedAt: now })
      .where(eq(expense.id, fileExpense.id));
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore lines, then unlink SourceOrderObservation -> still fails.
    await db
      .update(expense)
      .set({ deletedAt: null })
      .where(eq(expense.id, fileExpense.id));
    await db
      .update(sourceOrderObservation)
      .set({ purchaseId: null })
      .where(eq(sourceOrderObservation.id, fileObs!.id));
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 3. purchase_repair: link_products (exact Product), save_order_page (exact orderId + BrowserOrderLocator), fill_from_billing (exact Expense).
    const repairRunId = await makeCompletedRun("purchase_repair");
    const repairPurchase = await makePurchase("SYN-REPAIR-1");
    const repairPurchaseId = parseEntityId("purchase", repairPurchase.entityId);
    const repairProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Repair Product" }),
      TEST_ACTOR,
    );
    const otherProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Other Product" }),
      TEST_ACTOR,
    );
    const repairExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: repairPurchaseId,
      productId: parseEntityId("product", repairProduct.entityId),
      name: "Synthetic Repair Line",
      date: "2026-12-01",
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      cost: 4000n,
    });
    await db.insert(decision).values({
      channel: "assignment",
      subject: `repairWrite:${repairRunId}`,
      slot: `req-1:${repairExpense.id}`,
      field: "repairWrite",
      kind: "set",
      value: {
        receiptRef: "repair_syn1",
        kind: "link_products",
        runId: repairRunId,
        purchaseId: repairPurchase.entityId,
        line: { expenseId: repairExpense.id },
        undo: {
          expenseShortcode: repairExpense.shortcode,
          productShortcode: repairProduct.id,
          after: { productId: repairProduct.entityId },
        },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", repairRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Swapping to a DIFFERENT live Product must still fail verification.
    await db
      .update(expense)
      .set({ productId: parseEntityId("product", otherProduct.entityId) })
      .where(eq(expense.id, repairExpense.id));
    expect(await readParity("run", repairRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 3b. purchase_repair save_order_page: requires exact orderId AND live BrowserOrderLocator.
    const orderPageRunId = await makeCompletedRun("purchase_repair");
    const orderPagePurchase = await makePurchase("SYN-ORDER-PAGE-1");
    const orderPagePurchaseId = parseEntityId(
      "purchase",
      orderPagePurchase.entityId,
    );
    const vendorUuid = parseEntityId("vendor", vendorId);
    const [locatorRow] = await db
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: member.id,
        vendorId: vendorUuid,
        orderKey: "order:syn-order-page-1",
        orderId: "SYN-ORDER-PAGE-1",
        purchaseId: orderPagePurchaseId,
        detailUrl: "https://shop.example.test/orders/SYN-ORDER-PAGE-1",
        verifiedAt: now,
      })
      .returning({ id: browserOrderLocator.id });
    await db.insert(decision).values({
      channel: "assignment",
      subject: `repairWrite:${orderPageRunId}`,
      slot: `req-order-page:${orderPagePurchaseId}`,
      field: "repairWrite",
      kind: "set",
      value: {
        receiptRef: "repair_syn2",
        kind: "save_order_page",
        runId: orderPageRunId,
        purchaseId: orderPagePurchase.entityId,
        undo: {
          vendorId: vendorUuid,
          orderKey: "order:syn-order-page-1",
          after: {
            orderId: "SYN-ORDER-PAGE-1",
            locatorDetailUrl:
              "https://shop.example.test/orders/SYN-ORDER-PAGE-1",
            locatorVerifiedAt: now.toISOString(),
            locatorOrderId: "SYN-ORDER-PAGE-1",
            locatorPurchaseId: orderPagePurchase.entityId,
          },
        },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", orderPageRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing locator verifiedAt to another non-null timestamp must NOT keep 100 (Blocker #4c).
    await db
      .update(browserOrderLocator)
      .set({ verifiedAt: new Date("2026-12-11T00:00:00Z") })
      .where(eq(browserOrderLocator.id, locatorRow!.id));
    expect(await readParity("run", orderPageRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore verifiedAt, then verify a save_order_page receipt lacking locatorVerifiedAt does NOT score 100.
    await db
      .update(browserOrderLocator)
      .set({ verifiedAt: now })
      .where(eq(browserOrderLocator.id, locatorRow!.id));
    const missingTsRunId = await makeCompletedRun("purchase_repair");
    await db.insert(decision).values({
      channel: "assignment",
      subject: `repairWrite:${missingTsRunId}`,
      slot: `req-order-page-no-ts:${orderPagePurchaseId}`,
      field: "repairWrite",
      kind: "set",
      value: {
        receiptRef: "repair_syn2_nots",
        kind: "save_order_page",
        runId: missingTsRunId,
        purchaseId: orderPagePurchase.entityId,
        undo: {
          vendorId: vendorUuid,
          orderKey: "order:syn-order-page-1",
          after: {
            orderId: "SYN-ORDER-PAGE-1",
            locatorDetailUrl:
              "https://shop.example.test/orders/SYN-ORDER-PAGE-1",
            locatorOrderId: "SYN-ORDER-PAGE-1",
            locatorPurchaseId: orderPagePurchase.entityId,
          },
        },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", missingTsRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Change orderId to another populated string -> fails verification.
    await db
      .update(purchase)
      .set({ orderId: "SYN-ORDER-PAGE-OTHER" })
      .where(eq(purchase.id, orderPagePurchaseId));
    expect(await readParity("run", orderPageRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore orderId, then remove the saved BrowserOrderLocator -> still fails!
    await db
      .update(purchase)
      .set({ orderId: "SYN-ORDER-PAGE-1" })
      .where(eq(purchase.id, orderPagePurchaseId));
    await db
      .delete(browserOrderLocator)
      .where(eq(browserOrderLocator.id, locatorRow!.id));
    expect(await readParity("run", orderPageRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 3d. purchase_repair save_product_cover: verifies attached Image purpose still matches (Blocker #4b).
    const coverRunId = await makeCompletedRun("purchase_repair");
    const coverPurchase = await makePurchase("SYN-COVER-1");
    const coverProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Cover Product" }),
      TEST_ACTOR,
    );
    const coverImg = await insertWithShortcode(ctx.db, "image", {
      key: "syn/cover-repair.jpg",
      filename: "syn-cover-repair.jpg",
      status: "UPLOADED",
      sha256: "6".repeat(64),
      contentType: "image/jpeg",
      size: 1024,
    });
    const [coverAtt] = await db
      .insert(entityAttachment)
      .values({
        entityKind: "product",
        entityId: parseEntityId("product", coverProduct.entityId),
        imageId: coverImg.id,
        role: "attachment",
        purpose: "item",
      })
      .returning({ id: entityAttachment.id });
    await db.insert(decision).values({
      channel: "assignment",
      subject: `repairWrite:${coverRunId}`,
      slot: `req-cover:${coverProduct.entityId}`,
      field: "repairWrite",
      kind: "set",
      value: {
        receiptRef: "repair_syn_cover",
        kind: "save_product_cover",
        runId: coverRunId,
        purchaseId: coverPurchase.entityId,
        undo: {
          productShortcode: coverProduct.id,
          attachedImageShortcode: coverImg.shortcode,
        },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", coverRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing attachment purpose from "item" to "label" must NOT keep 100.
    await db
      .update(entityAttachment)
      .set({ purpose: "label" })
      .where(eq(entityAttachment.id, coverAtt!.id));
    expect(await readParity("run", coverRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 3c. purchase_repair fill_from_billing: requires exact repaired Expense outcome, not just any Expense.
    const billingRunId = await makeCompletedRun("purchase_repair");
    const billingPurchase = await makePurchase("SYN-BILLING-1");
    const billingPurchaseId = parseEntityId(
      "purchase",
      billingPurchase.entityId,
    );
    const billingExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: billingPurchaseId,
      name: "Synthetic Plan Charge",
      date: "2026-12-01",
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      cost: 1500n,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: billingPurchaseId,
      name: "Unrelated Surviving Line",
      date: "2026-12-01",
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      cost: 500n,
    });
    await db.insert(decision).values({
      channel: "assignment",
      subject: `repairWrite:${billingRunId}`,
      slot: `req-billing:${billingExpense.id}`,
      field: "repairWrite",
      kind: "set",
      value: {
        receiptRef: "repair_syn3",
        kind: "fill_from_billing",
        runId: billingRunId,
        purchaseId: billingPurchase.entityId,
        line: { expenseId: billingExpense.id },
        undo: {
          expenseShortcode: billingExpense.shortcode,
          after: {
            name: "Synthetic Plan Charge",
            lineBasis: "item_line",
            productId: null,
          },
        },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", billingRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing the repaired Expense's name breaks verification even while another Expense exists.
    await db
      .update(expense)
      .set({ name: "Mutated Charge Name" })
      .where(eq(expense.id, billingExpense.id));
    expect(await readParity("run", billingRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 4. purchase_validation: verifies exact diff, refuses null/unsupported diff, and checks skip targets.
    const validationRunId = await makeCompletedRun("purchase_validation");
    const valPurchase = await makePurchase("SYN-VAL-1");
    await db.insert(runOperation).values({
      runId: validationRunId,
      operationId: `val:${valPurchase.entityId}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: "d".repeat(64),
      startedAt: started,
      completedAt: now,
      result: runTargetOutcomeReceipt.parse({
        target: {
          entityKind: "purchase",
          entityId: valPurchase.entityId,
          workKey: "val-1",
          state: "completed",
          outcome: "updated",
          warning: null,
          diff: { orderId: { from: null, to: "SYN-VAL-1" } },
          completedAt: now.toISOString(),
          targetFingerprint: "d".repeat(64),
        },
      }),
    });
    expect(await readParity("run", validationRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Clearing orderId on the live Purchase fails verification.
    await db
      .update(purchase)
      .set({ orderId: null })
      .where(eq(purchase.id, parseEntityId("purchase", valPurchase.entityId)));
    expect(await readParity("run", validationRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 4b. purchase_validation null/unsupported diff fails, and explained skip verifies live target + skip basis.
    const nullDiffValRunId = await makeCompletedRun("purchase_validation");
    const valNullPurchase = await makePurchase("SYN-VAL-NULL");
    await db.insert(runOperation).values({
      runId: nullDiffValRunId,
      operationId: `val-null:${valNullPurchase.entityId}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: "d".repeat(64),
      startedAt: started,
      completedAt: now,
      result: runTargetOutcomeReceipt.parse({
        target: {
          entityKind: "purchase",
          entityId: valNullPurchase.entityId,
          workKey: "val-null",
          state: "completed",
          outcome: "verified",
          warning: null,
          diff: null,
          completedAt: now.toISOString(),
          targetFingerprint: "d".repeat(64),
        },
      }),
    });
    expect(await readParity("run", nullDiffValRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    const skipValRunId = await makeCompletedRun("purchase_validation");
    const valSkipPurchase = await makePurchase("SYN-VAL-SKIP");
    const valSkipPurchaseId = parseEntityId(
      "purchase",
      valSkipPurchase.entityId,
    );
    await db.insert(runOperation).values({
      runId: skipValRunId,
      operationId: `val-skip:${valSkipPurchase.entityId}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: "d".repeat(64),
      startedAt: started,
      completedAt: now,
      result: runTargetOutcomeReceipt.parse({
        target: {
          entityKind: "purchase",
          entityId: valSkipPurchase.entityId,
          workKey: "val-skip",
          state: "skipped",
          outcome: "skipped",
          warning: "Already verified for order SYN-VAL-SKIP",
          diff: { orderId: "SYN-VAL-SKIP" },
          completedAt: now.toISOString(),
          targetFingerprint: "d".repeat(64),
        },
      }),
    });
    expect(await readParity("run", skipValRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing the skip basis fails verification.
    await db
      .update(purchase)
      .set({ orderId: "SYN-VAL-SKIP-CHANGED" })
      .where(eq(purchase.id, valSkipPurchaseId));
    expect(await readParity("run", skipValRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 5. product_enrichment: productResearchFact compares live Product scalar against exact `after` value.
    const enrichRunId = await makeCompletedRun("product_enrichment");
    const enrichProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Enrich Product", model: "SYN-M1" }),
      TEST_ACTOR,
    );
    await db.insert(decision).values({
      channel: "assignment",
      subject: `product:${enrichProduct.entityId}`,
      slot: "fact_syn1",
      field: "productResearchFact",
      kind: "set",
      value: {
        runId: enrichRunId,
        productId: enrichProduct.entityId,
        after: "SYN-M1",
        fact: { field: "model", value: "SYN-M1" },
      },
      actorKind: "agent",
      actorId: ctx.actor.userId,
      at: now,
    });
    expect(await readParity("run", enrichRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing Product.model to a DIFFERENT populated value must still break verification.
    await db
      .update(product)
      .set({ model: "SYN-M2-CHANGED" })
      .where(eq(product.id, parseEntityId("product", enrichProduct.entityId)));
    expect(await readParity("run", enrichRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 6. photo_inventory: verifies EntityAttachment exists AND matches commitReceipt.purpose.
    const photoRunId = await makeCompletedRun("photo_inventory");
    const photoProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Photo Product" }),
      TEST_ACTOR,
    );
    const photoImg = await insertWithShortcode(ctx.db, "image", {
      key: "syn/photo.jpg",
      filename: "syn-photo.jpg",
      status: "UPLOADED",
      sha256: "e".repeat(64),
      contentType: "image/jpeg",
      size: 2048,
    });
    const [attachment] = await db
      .insert(entityAttachment)
      .values({
        entityKind: "product",
        entityId: parseEntityId("product", photoProduct.entityId),
        imageId: photoImg.id,
        role: "attachment",
        purpose: "item",
      })
      .returning({ id: entityAttachment.id });
    await db.insert(photoRunImage).values({
      runId: photoRunId,
      imageId: photoImg.id,
      workKey: "photo-1",
      state: "completed",
      targetFingerprint: "e".repeat(64),
      outcome: "attached",
      commitReceipt: {
        groupKey: "grp-1",
        productId: photoProduct.id,
        purpose: "item",
      },
      completedAt: now,
    });
    expect(await readParity("run", photoRunId)).toEqual(
      parityOf({
        score: 100,
        status: "complete",
        band: "complete",
        blankReason: null,
      }),
    );
    // Changing EntityAttachment.purpose breaks verification even while attached!
    await db
      .update(entityAttachment)
      .set({ purpose: "label" })
      .where(eq(entityAttachment.id, attachment!.id));
    expect(await readParity("run", photoRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
    // Restore purpose, then soft-delete EntityAttachment -> still fails!
    await db
      .update(entityAttachment)
      .set({ purpose: "item", deletedAt: now })
      .where(eq(entityAttachment.id, attachment!.id));
    expect(await readParity("run", photoRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );
  });

  it("folds dated-event requirement into shipment_tracking_progress", async () => {
    const member = await seedMemberParty();
    const db = unwrapDb(ctx.db);
    const holder = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      mailboxId: "syn-ship-mailbox",
      checksum: "f".repeat(64),
      messageId: "<syn-ship@example.test>",
      subject: "Synthetic Shipment Notice",
      sender: "carrier@example.test",
      receivedAt: new Date("2026-12-01T12:00:00Z"),
      status: "completed",
    });
    const sourceKey = `email:${holder.id}`;
    const [capture] = await db
      .insert(shipmentSourceCapture)
      .values({
        sourceKey,
        checksum: "f".repeat(64),
        emailId: holder.id,
        actorUserId: ctx.actor.userId,
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", holder.shortcode),
          checksum: "f".repeat(64),
        },
      })
      .returning();

    const makeShipment = async (
      events: Array<{
        kind: "in_transit" | "delivered";
        time: { kind: "date"; value: string } | { kind: "unknown" };
      }>,
    ) => {
      const s = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purpose: "incoming",
        purchaseAssociationReviewed: true,
      });
      const [pkg] = await db
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: `pkg-${s.id}`,
          shipmentId: s.id,
        })
        .returning();
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        await db.insert(shipmentObservation).values({
          shipmentId: s.id,
          sourceCaptureId: capture!.id,
          sourceKey,
          sourcePackageId: pkg!.id,
          occurrenceKey: `occ-${i}`,
          fingerprint: `fp-${s.id}-${i}`,
          firstSeenAt: new Date("2026-12-05T12:00:00Z"),
          lastSeenAt: new Date("2026-12-05T12:00:00Z"),
          event: {
            sourceEventKey: null,
            kind: ev.kind,
            time: ev.time,
            timeBasis: "stated_event",
            rawStatus: ev.kind,
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: null,
          },
        });
      }
      return s.id;
    };

    const undatedMovementId = await makeShipment([
      { kind: "in_transit", time: { kind: "unknown" } },
      { kind: "delivered", time: { kind: "date", value: "2026-12-05" } },
    ]);
    const undatedDeliveredId = await makeShipment([
      { kind: "in_transit", time: { kind: "date", value: "2026-12-03" } },
      { kind: "delivered", time: { kind: "unknown" } },
    ]);
    const bothDatedId = await makeShipment([
      { kind: "in_transit", time: { kind: "date", value: "2026-12-03" } },
      { kind: "delivered", time: { kind: "date", value: "2026-12-05" } },
    ]);

    const results = await storedEntryFor("shipment").evaluate(ctx.db, [
      undatedMovementId,
      undatedDeliveredId,
      bothDatedId,
    ]);
    const byId = new Map(results.map((r) => [r.id, r.checks]));
    expect(byId.get(undatedMovementId)?.shipment_tracking_progress).toBe("gap");
    expect(byId.get(undatedDeliveredId)?.shipment_tracking_progress).toBe(
      "gap",
    );
    expect(byId.get(bothDatedId)?.shipment_tracking_progress).toBe("pass");
  });

  it("invalidates a verified Run snapshot automatically when a verified target mutates", async () => {
    const member = await seedMemberParty();
    const db = unwrapDb(ctx.db);
    const started = new Date("2026-12-10T11:55:00Z");
    const ended = new Date("2026-12-10T12:00:00Z");

    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Run Invalidation Vendor",
    );
    const v = await readVendorById(ctx.db, vendorId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Run Invalidation Project",
      defaultTrade: "building",
    });
    const targetPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: v.id,
      defaultProjectId: project.id,
      date: "2026-12-01",
      orderId: "SYN-INVALIDATE-ORIG",
      statedTotal: 55,
    });
    const targetPurchaseId = parseEntityId("purchase", targetPurchase.entityId);
    const unrelatedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: v.id,
      defaultProjectId: project.id,
      date: "2026-12-01",
      orderId: "SYN-INVALIDATE-UNRELATED",
      statedTotal: 30,
    });
    const unrelatedPurchaseId = parseEntityId(
      "purchase",
      unrelatedPurchase.entityId,
    );

    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "purchase_validation",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-invalidate:${crypto.randomUUID()}`,
    });
    const unrelatedRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "purchase_validation",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-invalidate-unrelated:${crypto.randomUUID()}`,
    });
    await db
      .update(run)
      .set({ startedAt: started, endedAt: ended, status: "completed" })
      .where(sql`${run.id} IN (${runId}, ${unrelatedRunId})`);
    await db.insert(runOperation).values([
      {
        runId,
        operationId: `validate:${targetPurchaseId}`,
        kind: "target_outcome",
        state: "completed",
        inputFingerprint: "f".repeat(64),
        startedAt: started,
        completedAt: ended,
        result: runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "purchase",
            entityId: targetPurchaseId,
            workKey: "validate-invalidate",
            state: "completed",
            outcome: "updated",
            warning: null,
            diff: { orderId: { to: "SYN-INVALIDATE-ORIG" } },
            completedAt: ended.toISOString(),
            targetFingerprint: "f".repeat(64),
          },
        }),
      },
      {
        runId: unrelatedRunId,
        operationId: `validate:${unrelatedPurchaseId}`,
        kind: "target_outcome",
        state: "completed",
        inputFingerprint: "a".repeat(64),
        startedAt: started,
        completedAt: ended,
        result: runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "purchase",
            entityId: unrelatedPurchaseId,
            workKey: "validate-unrelated",
            state: "completed",
            outcome: "updated",
            warning: null,
            diff: { orderId: { to: "SYN-INVALIDATE-UNRELATED" } },
            completedAt: ended.toISOString(),
            targetFingerprint: "a".repeat(64),
          },
        }),
      },
    ]);

    // Also create a completed mail_import Run linked to a Shipment so we prove
    // Shipment mutation invalidates ONLY that Run (Blocker #2b).
    const shipChecksum = "5".repeat(64);
    const [shipOm] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: member.id, rawChecksum: shipChecksum })
      .returning({ id: orderMail.id });
    const shipMail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      orderMailId: shipOm!.id,
      mailboxId: "syn-inv-ship",
      checksum: shipChecksum,
      messageId: "<syn-inv-ship@example.test>",
      subject: "Synthetic Shipment Invalidation",
      sender: "carrier@example.test",
      receivedAt: started,
      status: "completed",
    });
    const shipRow = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic Invalidation Parcel",
      purpose: "incoming",
      purchaseAssociationReviewed: true,
    });
    const [shipCap] = await db
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `email:${shipMail.id}`,
        checksum: shipChecksum,
        emailId: shipMail.id,
        actorUserId: ctx.actor.userId,
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", shipMail.shortcode),
          checksum: shipChecksum,
        },
      })
      .returning();
    const [shipPkg] = await db
      .insert(shipmentSourcePackage)
      .values({
        sourceKey: `email:${shipMail.id}`,
        packageKey: `pkg-inv-${shipRow.id}`,
        shipmentId: shipRow.id,
      })
      .returning();
    await db.insert(shipmentObservation).values({
      shipmentId: shipRow.id,
      sourceCaptureId: shipCap!.id,
      sourceKey: `email:${shipMail.id}`,
      sourcePackageId: shipPkg!.id,
      occurrenceKey: "occ-inv-1",
      fingerprint: `fp-inv-${shipRow.id}`,
      firstSeenAt: started,
      lastSeenAt: ended,
      event: {
        sourceEventKey: null,
        kind: "delivered",
        time: { kind: "date", value: "2026-12-05" },
        timeBasis: "stated_event",
        rawStatus: "delivered",
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: null,
      },
    });
    const shipRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-invalidate-ship:${crypto.randomUUID()}`,
    });
    await db
      .update(run)
      .set({
        startedAt: started,
        endedAt: ended,
        status: "completed",
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: shipOm!.id, checksum: shipChecksum }],
        },
      })
      .where(eq(run.id, shipRunId));
    await db.insert(runOperation).values({
      runId: shipRunId,
      operationId: `mail-outcome:${shipMail.id}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: shipChecksum,
      startedAt: started,
      completedAt: ended,
      result: {
        mailOutcome: {
          id: crypto.randomUUID(),
          judgment: {
            kind: "linked",
            event: "shipment",
            shipmentId: shipRow.shortcode,
            purchases: [],
          },
          producer: null,
          checksum: shipChecksum,
          fingerprint: null,
          createdAt: ended.toISOString(),
        },
        ...runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "email",
            entityId: shipMail.id,
            workKey: "inv-ship-1",
            state: "completed",
            outcome: "verified",
            warning: null,
            diff: null,
            completedAt: ended.toISOString(),
            targetFingerprint: shipChecksum,
          },
        }),
      },
    });

    // Publish initial clean snapshots, stamp unrelatedRun with a sentinel computedAt,
    // and clear dirty targets so snapshot fast-path is clean.
    const sentinelTime = new Date("2026-12-01T00:00:00.000Z");
    await publishQualityFixtures(ctx.db, "run");
    await db
      .update(qualitySnapshot)
      .set({ computedAt: sentinelTime })
      .where(
        and(
          eq(qualitySnapshot.kind, "run"),
          eq(qualitySnapshot.entityId, unrelatedRunId),
        ),
      );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    const brandedRunId = parseEntityId("run", runId);
    const brandedUnrelatedId = parseEntityId("run", unrelatedRunId);
    const brandedShipRunId = parseEntityId("run", shipRunId);
    const beforeClean = await db.execute<{ stale: boolean }>(
      sql`SELECT ${qualityDirtyExistsSql("run")} AS stale`,
    );
    expect(beforeClean.rows[0]?.stale).toBe(false);
    expect(
      (await loadDataQualities(ctx.db, "run", [brandedRunId], "live")).get(
        brandedRunId,
      ),
    ).toMatchObject({ score: 100, status: "complete" });
    expect(
      (await loadDataQualities(ctx.db, "run", [brandedShipRunId], "live")).get(
        brandedShipRunId,
      ),
    ).toMatchObject({ score: 100, status: "complete" });

    // Mutate the verified target Purchase WITHOUT touching or manually republishing the Run.
    await db
      .update(purchase)
      .set({ orderId: "SYN-INVALIDATE-DRIFTED" })
      .where(eq(purchase.id, targetPurchaseId));

    // Target mutation immediately marks Run quality stale and drops live score from 100.
    const afterMutate = await db.execute<{ stale: boolean }>(
      sql`SELECT ${qualityDirtyExistsSql("run")} AS stale`,
    );
    expect(afterMutate.rows[0]?.stale).toBe(true);
    expect(
      (await loadDataQualities(ctx.db, "run", [brandedRunId], "live")).get(
        brandedRunId,
      ),
    ).toMatchObject({
      score: null,
      status: "defect",
      blankReason: "failed",
    });

    // Draining captured derived writes refreshes ONLY the affected Run's stored snapshot
    // and leaves the unrelated completed Run's snapshot untouched (no full sweep!).
    await drainFixtureDerivedWrites(ctx.db);
    expect(
      (await loadDataQualities(ctx.db, "run", [brandedRunId], "stored")).get(
        brandedRunId,
      ),
    ).toMatchObject({
      score: null,
      status: "defect",
      blankReason: "failed",
    });
    const unrelatedAfterPurchaseDrain = (
      await db
        .select({ computedAt: qualitySnapshot.computedAt })
        .from(qualitySnapshot)
        .where(
          and(
            eq(qualitySnapshot.kind, "run"),
            eq(qualitySnapshot.entityId, unrelatedRunId),
          ),
        )
    )[0]!;
    expect(unrelatedAfterPurchaseDrain.computedAt.toISOString()).toBe(
      sentinelTime.toISOString(),
    );
    expect(
      (
        await loadDataQualities(ctx.db, "run", [brandedUnrelatedId], "stored")
      ).get(brandedUnrelatedId),
    ).toMatchObject({ score: 100, status: "complete" });

    // Soft-deleting the linked Shipment invalidates ONLY the Shipment's Run,
    // not the unrelated completed Run (Blocker #2b).
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await db
      .update(shipment)
      .set({ deletedAt: ended })
      .where(eq(shipment.id, shipRow.id));
    const afterShipmentMutate = await db.execute<{ stale: boolean }>(
      sql`SELECT ${qualityDirtyExistsSql("run")} AS stale`,
    );
    expect(afterShipmentMutate.rows[0]?.stale).toBe(true);
    expect(
      (await loadDataQualities(ctx.db, "run", [brandedShipRunId], "live")).get(
        brandedShipRunId,
      ),
    ).toMatchObject({
      score: null,
      status: "defect",
      blankReason: "failed",
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(
      (
        await loadDataQualities(ctx.db, "run", [brandedShipRunId], "stored")
      ).get(brandedShipRunId),
    ).toMatchObject({
      score: null,
      status: "defect",
      blankReason: "failed",
    });
    const unrelatedAfterShipDrain = (
      await db
        .select({ computedAt: qualitySnapshot.computedAt })
        .from(qualitySnapshot)
        .where(
          and(
            eq(qualitySnapshot.kind, "run"),
            eq(qualitySnapshot.entityId, unrelatedRunId),
          ),
        )
    )[0]!;
    expect(unrelatedAfterShipDrain.computedAt.toISOString()).toBe(
      sentinelTime.toISOString(),
    );

    // Deleting one BrowserOrderLocator invalidates ONLY the save_order_page Run for that
    // (ledgerPartyId, vendorId, orderKey) identity, not an unrelated Run sharing the same orderKey
    // under a different vendor.
    const otherVendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Run Invalidation Other Vendor",
    );
    const otherVendor = await readVendorById(ctx.db, otherVendorId);
    const makeOrderPageRun = async (
      orderId: string,
      orderKey: string,
      targetVendor: { shortcode: string; uuid: typeof vendorId },
    ) => {
      const p = await createRepoEntity(ctx, "purchase", {
        vendorId: targetVendor.shortcode,
        defaultProjectId: project.id,
        orderId,
        date: "2026-12-10",
        statedTotal: 19,
      });
      const pUuid = parseEntityId("purchase", p.entityId);
      const rId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "purchase_repair",
        status: "completed",
        trigger: "manual",
        ledgerPartyId: member.id,
        clientKey: `syn-loc:${targetVendor.uuid}:${orderKey}:${crypto.randomUUID()}`,
      });
      await db
        .update(run)
        .set({ startedAt: started, endedAt: ended })
        .where(eq(run.id, rId));
      const [loc] = await db
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: member.id,
          vendorId: targetVendor.uuid,
          orderKey,
          orderId,
          purchaseId: pUuid,
          detailUrl: `https://shop.example.test/orders/${orderId}`,
          verifiedAt: ended,
        })
        .returning({ id: browserOrderLocator.id });
      await db.insert(decision).values({
        channel: "assignment",
        subject: `repairWrite:${rId}`,
        slot: `req-loc:${pUuid}`,
        field: "repairWrite",
        kind: "set",
        value: {
          receiptRef: `repair_${orderId}`,
          kind: "save_order_page",
          runId: rId,
          purchaseId: p.entityId,
          undo: {
            vendorId: targetVendor.uuid,
            orderKey,
            after: {
              orderId,
              locatorDetailUrl: `https://shop.example.test/orders/${orderId}`,
              locatorVerifiedAt: ended.toISOString(),
              locatorOrderId: orderId,
              locatorPurchaseId: p.entityId,
            },
          },
        },
        actorKind: "agent",
        actorId: ctx.actor.userId,
        at: ended,
      });
      await publishQualityFixtures(ctx.db, "run");
      return { rId, locId: loc!.id };
    };
    const locRunA = await makeOrderPageRun(
      "SYN-LOC-COLLIDE",
      "order:syn-loc-collide",
      { shortcode: v.id, uuid: vendorId },
    );
    const locRunB = await makeOrderPageRun(
      "SYN-LOC-COLLIDE",
      "order:syn-loc-collide",
      { shortcode: otherVendor.id, uuid: otherVendorId },
    );
    await db
      .update(qualitySnapshot)
      .set({ computedAt: sentinelTime })
      .where(
        and(
          eq(qualitySnapshot.kind, "run"),
          eq(qualitySnapshot.entityId, locRunB.rId),
        ),
      );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await db
      .delete(browserOrderLocator)
      .where(eq(browserOrderLocator.id, locRunA.locId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(
      (
        await loadDataQualities(
          ctx.db,
          "run",
          [parseEntityId("run", locRunA.rId)],
          "stored",
        )
      ).get(parseEntityId("run", locRunA.rId)),
    ).toMatchObject({ score: null, status: "defect", blankReason: "failed" });
    const locRunBAfter = (
      await db
        .select({ computedAt: qualitySnapshot.computedAt })
        .from(qualitySnapshot)
        .where(
          and(
            eq(qualitySnapshot.kind, "run"),
            eq(qualitySnapshot.entityId, locRunB.rId),
          ),
        )
    )[0]!;
    expect(locRunBAfter.computedAt.toISOString()).toBe(
      sentinelTime.toISOString(),
    );
  });
});
