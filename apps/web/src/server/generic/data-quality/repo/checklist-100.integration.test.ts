import {
  type DataQualityBlankReason,
  type DataQualityScoreBand,
  type DataQualityStatus,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
} from "@cubby/schemas/identifiers";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { entityRecordCompleteSql } from "~/domains/observability/server/repo/cohorts";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  decision,
  emailPurchaseLink,
  entityAttachment,
  expense,
  imageProcessingJob,
  photoRunImage,
  product,
  purchase,
  qualitySnapshot,
  run,
  runOperation,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { requireActor } from "~/server/http/request-context";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { storedEntryFor } from "./entry";
import { loadDataQualities } from "./hydrate";
import { scoreBandSql, scoreSql, statusSql } from "./sql";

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

    for (const id of [
      failedId,
      dispatchFailedId,
      stuckRunningId,
      cancelledId,
      pausedSourceId,
      scheduledWaitId,
      quietHoursRoutineId,
      needsReviewId,
      uncheckedPurposeId,
      oldCheckedNoTargetsId,
    ]) {
      expect(await readParity("run", id)).toEqual(
        parityOf({
          score: null,
          status: "not_assessed",
          band: null,
          blankReason: "not_checked",
        }),
      );
    }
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

    // 1. mail_import: target_outcome (imported) + live Email + live EmailPurchaseLink + live Purchase.
    const mailRunId = await makeCompletedRun("mail_import");
    const mailPurchase = await makePurchase("SYN-MAIL-1");
    const mailRow = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      mailboxId: "syn-mailbox",
      checksum: "b".repeat(64),
      messageId: "<syn-mail-1@example.test>",
      subject: "Synthetic Order Receipt",
      sender: "orders@example.test",
      receivedAt: started,
      status: "completed",
    });
    await db.insert(emailPurchaseLink).values({
      emailId: mailRow.id,
      purchaseId: parseEntityId("purchase", mailPurchase.entityId),
      kind: "accepted",
    });
    await db.insert(runOperation).values({
      runId: mailRunId,
      operationId: `mail-outcome:${mailRow.id}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: "b".repeat(64),
      startedAt: started,
      completedAt: now,
      result: {
        mailOutcome: {
          id: crypto.randomUUID(),
          judgment: { kind: "imported", lines: [], total: 40 },
          producer: null,
          checksum: "b".repeat(64),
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
            targetFingerprint: "b".repeat(64),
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
    // Break the saved result by deleting the linked Purchase.
    await db
      .update(purchase)
      .set({ deletedAt: now })
      .where(eq(purchase.id, parseEntityId("purchase", mailPurchase.entityId)));
    expect(await readParity("run", mailRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 2. file_import: commit_purchase_import referencing a live Purchase.
    const fileRunId = await makeCompletedRun("file_import");
    const filePurchase = await makePurchase("SYN-FILE-1");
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
    // Break the saved result by deleting the committed Purchase.
    await db
      .update(purchase)
      .set({ deletedAt: now })
      .where(eq(purchase.id, parseEntityId("purchase", filePurchase.entityId)));
    expect(await readParity("run", fileRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 3. purchase_repair: repairWrite (link_products) referencing live Purchase, Expense, and linked Product.
    const repairRunId = await makeCompletedRun("purchase_repair");
    const repairPurchase = await makePurchase("SYN-REPAIR-1");
    const repairProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Repair Product" }),
      TEST_ACTOR,
    );
    const repairExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: parseEntityId("purchase", repairPurchase.entityId),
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
    // Break the saved result by unlinking the Product from the Expense.
    await db
      .update(expense)
      .set({ productId: null })
      .where(eq(expense.id, repairExpense.id));
    expect(await readParity("run", repairRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 4. purchase_validation: target_outcome with diff matching live Purchase.orderId.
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
    // Break the saved result by clearing orderId on the live Purchase.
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

    // 5. product_enrichment: productResearchFact (model) matching live Product.model.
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
    // Break the saved result by clearing Product.model.
    await db
      .update(product)
      .set({ model: null })
      .where(eq(product.id, parseEntityId("product", enrichProduct.entityId)));
    expect(await readParity("run", enrichRunId)).toEqual(
      parityOf({
        score: null,
        status: "defect",
        band: "defect",
        blankReason: "failed",
      }),
    );

    // 6. photo_inventory: PhotoRunImage attached to a live Product via EntityAttachment.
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
    // Break the saved result by soft-deleting the EntityAttachment.
    await db
      .update(entityAttachment)
      .set({ deletedAt: now })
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
});
