import {
  type ImageId,
  type ImageJobId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import {
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
  IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-processing";
import { providerFor } from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  imageDescriptionInputFingerprint,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import {
  imageExecutionReceipts,
  seedSubjectLiftWithDerivative,
  readImageExecutions,
  releaseImageFixture,
  updateImageExecution,
} from "~/domains/image-processing/server/testing/image-execution.fixtures";
import {
  createUploadedImageRecord,
  deleteImages,
  imageScaffold,
} from "~/domains/image/server/repo/image";
import {
  loadImageAnalysisEvidence,
  loadImageAnalysisSummaries,
} from "~/domains/image/server/repo/image-analysis-summary";
import { confirmImageDescription } from "~/domains/image/server/repo/image-description-confirmation";
import { loadSelectedDescriptionEvidence } from "~/domains/image/server/repo/image-description-selection";
import { hydrateImageReadProjection } from "~/domains/image/server/repo/image-read-projection";
import type { DatabaseChanges } from "~/lib/doorbell";
import { aiBudgetWindow, fundingResumeAt } from "~/server/ai/budget-window";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as funding from "~/server/ai/funding";
import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  appSettings,
  aiAnalysis,
  image,
  imageDerivative,
  imageProcessingJob,
  imageProcessingOrphan,
  searchDocument,
} from "~/server/db/schema";
import { drainDerivedRefreshFrontier } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import { dispatchImageProcessingWakeup } from "../service/dispatch";
import {
  claimImageProcessingJob,
  completeImageProcessingJob,
  getImageProcessingReadProjection,
  saveImageDescriptionAnalysis,
  createImageProcessingJob,
  retireObsoleteImageProcessingJobs,
  retryImageProcessingNow,
} from "./image-processing";
import { loadImageProcessingIssues } from "./image-processing-issues";
import {
  ensureCurrentImageWork,
  persistImageProcessingSubmission,
  scheduleAutomaticSubjectLiftIfEligible,
} from "./image-processing-submission";
import { loadImageRepresentations } from "./image-representations";

describe("durable image representations", () => {
  const ctx = withTestDb();
  const hash = "a".repeat(64);
  async function uploadedSource() {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "object.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, row.id));
    return row;
  }

  const scheduleLift = (imageId: ImageId, sourceContentHash: string) =>
    createImageProcessingJob(ctx.db, {
      imageId,
      kind: "subject_lift",
      sourceContentHash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    });

  async function source() {
    const row = await uploadedSource();
    const jobId = await scheduleLift(parseEntityId("image", row.id), hash);
    if (!jobId) throw new Error("Expected persisted job");
    return { ...row, jobId };
  }

  async function sourceWithDerivative() {
    const row = await uploadedSource();
    const scheduled = await seedSubjectLiftWithDerivative(ctx.db, {
      imageId: parseEntityId("image", row.id),
      sourceContentHash: hash,
      key: `pending/${crypto.randomUUID()}.png`,
    });
    return { ...row, ...scheduled };
  }

  // Concurrent schedulers must converge on the one job per natural key; its
  // shortcode is minted once, never swallowed as a duplicate of the key.
  it("schedules the same image job concurrently as one row with one shortcode", async () => {
    const row = await source();
    const identity = {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image" as const,
      sourceContentHash: hash,
      processorRevision: IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
    };
    const ids = await Promise.all(
      Array.from({ length: 4 }, () =>
        createImageProcessingJob(ctx.db, identity),
      ),
    );
    const rows = await getDb(ctx.db)
      .select({
        id: imageProcessingJob.id,
        kind: imageProcessingJob.kind,
        shortcode: imageProcessingJob.shortcode,
      })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, identity.imageId));
    const descriptions = rows.filter((job) => job.kind === "describe_image");
    expect(descriptions).toHaveLength(1);
    expect(ids).toEqual(Array.from({ length: 4 }, () => descriptions[0]!.id));
    expect(rows).toHaveLength(2);
    expect(rows.every((job) => job.shortcode.startsWith("IPR-"))).toBe(true);
    expect(new Set(rows.map((job) => job.shortcode)).size).toBe(2);
  });

  // Retiring a source must settle its old intent without producing a remote
  // capability or leaving the processing payload permanently pending.
  it("settles an obsolete image source as skipped under its Job fence", async () => {
    const row = await source();
    const cloudJobId = await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!cloudJobId) throw new Error("Missing cloud job");
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "b".repeat(64) })
      .where(eq(image.id, row.id));
    const payload = async (jobId: ImageJobId) =>
      (
        await getDb(ctx.db)
          .select()
          .from(imageProcessingJob)
          .where(eq(imageProcessingJob.id, jobId))
      )[0]!;
    // Cloud work is settled by the claim of its drain.
    await dispatchImageProcessingWakeup(ctx.db, cloudJobId);
    expect(await payload(cloudJobId)).toMatchObject({
      state: "skipped",
      leaseUntil: null,
    });
    // Parked device work no device would claim is settled by the watchdog.
    expect(await retireObsoleteImageProcessingJobs(ctx.db, { limit: 10 })).toBe(
      1,
    );
    expect(await payload(row.jobId)).toMatchObject({
      state: "skipped",
      attemptId: null,
      leaseUntil: null,
    });
  });

  it("defers a cloud description using funding holds without loading dashboard status", async () => {
    const row = await source();
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Missing cloud job");
    const dashboard = vi.spyOn(funding, "readAiFundingStatus");
    const now = new Date();
    const refusal = {
      until: now.getTime() + 60_000,
      reason: "Synthetic refusal",
    };
    const holds = vi.fn(async () => ({
      openaiCredit: refusal,
      credit: refusal,
      googleCredit: refusal,
      paid: refusal,
    }));
    vi.useFakeTimers({ now, toFake: ["Date"] });
    setCfEnv(
      fromPartial<Env>({
        AI_GATEWAY_EGRESS: { getByName: () => ({ fundingRefusals: holds }) },
      }),
    );
    try {
      expect(await dispatchImageProcessingWakeup(ctx.db, jobId)).toBe(
        "deferred",
      );
      expect(holds).toHaveBeenCalledExactlyOnceWith(now.getTime());
      expect(dashboard).not.toHaveBeenCalled();
      const [job] = await getDb(ctx.db)
        .select({
          waitReason: imageProcessingJob.waitReason,
          runAt: imageProcessingJob.runAt,
        })
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.id, jobId));
      expect(job).toEqual({
        waitReason: "ai_funding_window",
        runAt: fundingResumeAt(aiBudgetWindow(now).end),
      });
    } finally {
      setCfEnv(undefined);
      vi.useRealTimers();
      dashboard.mockRestore();
    }
  });

  // Regression: a GIF's device command failed validation on every pull
  // (HTTP 500), so its parked device work could never settle.
  it("settles device work on a type no device command carries, and keeps its cloud work", async () => {
    const row = await source();
    const cloudJobId = await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!cloudJobId) throw new Error("Missing cloud job");
    await getDb(ctx.db)
      .update(image)
      .set({ contentType: "image/gif" })
      .where(eq(image.id, row.id));
    expect(await retireObsoleteImageProcessingJobs(ctx.db, { limit: 10 })).toBe(
      1,
    );
    const states = await getDb(ctx.db)
      .select({ id: imageProcessingJob.id, state: imageProcessingJob.state })
      .from(imageProcessingJob)
      .where(inArray(imageProcessingJob.id, [row.jobId, cloudJobId]));
    expect(
      Object.fromEntries(states.map((entry) => [entry.id, entry.state])),
    ).toEqual({
      [row.jobId]: "skipped",
      [cloudJobId]: "pending",
    });
  });

  it("does not keep a completed cutout in eligibility review because the cloud description requested review", async () => {
    const row = await source();
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected description job");
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({
        state: "ready",
        result: { description: { cutoutEligibility: "review" } },
      })
      .where(eq(imageProcessingJob.id, jobId));
    expect(
      (await loadImageProcessingIssues(ctx.db, [row.shortcode])).get(
        row.shortcode,
      ),
    ).toBe("review_needed");
    const lease = await claimImageProcessingJob(ctx.db, {
      jobId: row.jobId,
      kinds: ["subject_lift"],
      leaseMs: 60000,
    });
    if (!lease) throw new Error("Expected cutout lease");
    const outcome = {
      kind: "subject_lift" as const,
      status: "completed" as const,
      sha256: "b".repeat(64),
      width: 10,
      height: 10,
      contentType: "image/png" as const,
    };
    await completeImageProcessingJob(ctx.db, {
      result: {
        jobId: row.jobId,
        attemptId: lease.attemptId,
        completedAt: new Date().toISOString(),
        outcome,
      },
      verifiedDerivative: outcome,
    });
    expect(
      (await loadImageProcessingIssues(ctx.db, [row.shortcode])).get(
        row.shortcode,
      ),
    ).toBeNull();
  });

  // Image selection and its shared Job claim must agree about due time even
  // when the application and PostgreSQL clocks differ.
  it("claims freshly due image work using the same clock as its Job", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 30_000));
    try {
      const row = await source();
      const messages: DatabaseChanges[] = [];
      setCfEnv(
        fromPartial<Env>({
          DB_FRESHNESS: {
            getByName: () => ({
              publishChanges: async (changes: DatabaseChanges) => {
                messages.push(changes);
              },
            }),
          },
        }),
      );
      const claimed = await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60_000,
      });
      expect(claimed).toMatchObject({ id: row.jobId, kind: "subject_lift" });
      const [jobIdentity] = await getDb(ctx.db)
        .select({ shortcode: imageProcessingJob.shortcode })
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.id, row.jobId));
      expect(messages).toContainEqual({
        imageJob: [jobIdentity?.shortcode],
        imageStatus: [row.shortcode],
      });
    } finally {
      setCfEnv(undefined);
      vi.useRealTimers();
    }
  });

  it("rotates released attempt output keys and rejects stale completion without orphaning the current result", async () => {
    const row = await source();
    const first = await claimImageProcessingJob(ctx.db, {
      jobId: row.jobId,
      kinds: ["subject_lift"],
      leaseMs: 60000,
    });
    if (!first) throw new Error("Expected first lease");
    expect(
      await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      }),
    ).toBeNull();
    await releaseImageFixture(ctx.db, row.jobId);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(imageProcessingJob)
          .where(eq(imageProcessingJob.id, row.jobId))
      )[0],
    ).toMatchObject({ state: "pending", attemptId: first.attemptId });
    const second = await claimImageProcessingJob(ctx.db, {
      jobId: row.jobId,
      kinds: ["subject_lift"],
      leaseMs: 60000,
    });
    if (!second) throw new Error("Expected second lease");
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(second.derivativeKey).not.toBe(first.derivativeKey);
    const stale = await completeImageProcessingJob(ctx.db, {
      result: {
        jobId: row.jobId,
        attemptId: first.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "subject_lift",
          status: "skipped",
          reason: "no_subject",
        },
      },
    });
    expect(stale).toEqual({ adopted: false, orphanKey: null });
    const result = {
      jobId: second.id,
      attemptId: second.attemptId,
      completedAt: new Date().toISOString(),
      outcome: {
        kind: "subject_lift" as const,
        status: "completed" as const,
        sha256: "b".repeat(64),
        width: 10,
        height: 10,
        contentType: "image/png" as const,
      },
    };
    expect(
      (
        await completeImageProcessingJob(ctx.db, {
          result,
          verifiedDerivative: result.outcome,
        })
      ).adopted,
    ).toBe(true);
    expect(
      await completeImageProcessingJob(ctx.db, {
        result,
        verifiedDerivative: result.outcome,
      }),
    ).toEqual({ adopted: false, orphanKey: null });
    const representations = (
      await loadImageRepresentations(ctx.db, [row.shortcode])
    ).get(row.shortcode);
    expect(representations?.preferredKind).toBe("transparent");
    expect(representations?.transparent).toContain(second.derivativeKey);
    const originalUrl = representations!.original;
    const date = new Date();
    const projected = await hydrateImageReadProjection(ctx.db, {
      updatedAt: date,
      related: [
        {
          image: {
            id: row.shortcode,
            url: originalUrl,
            representations: {
              original: originalUrl,
              transparent: null,
              preferred: originalUrl,
              preferredKind: "original" as const,
            },
          },
        },
      ],
    });
    expect(projected.updatedAt).toBe(date);
    expect(projected.related[0]?.image.url).toBe(originalUrl);
    expect(projected.related[0]?.image.representations?.preferred).toBe(
      representations?.transparent,
    );

    await getDb(ctx.db)
      .update(image)
      .set({ useOriginal: true })
      .where(eq(image.id, row.id));
    expect(
      (await loadImageRepresentations(ctx.db, [row.shortcode])).get(
        row.shortcode,
      )?.preferredKind,
    ).toBe("original");
    const orphanRows = await getDb(ctx.db)
      .select()
      .from(imageProcessingOrphan)
      .where(eq(imageProcessingOrphan.key, second.derivativeKey!));
    expect(orphanRows).toHaveLength(0);
  });

  it("claims device work even with legacy disabled and paused settings", async () => {
    const row = await source();
    await getDb(ctx.db)
      .insert(appSettings)
      .values({
        id: "00000000-0000-4000-8000-000000000071",
        metadata: { enabled: false, paused: true },
      });
    expect(
      await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      }),
    ).not.toBeNull();
    const [job] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, row.jobId));
    expect(job?.state).toBe("pending");
    expect(job?.attemptId).toEqual(expect.any(String));
  });

  it("retains a successful earlier cutout when the new policy job fails", async () => {
    const row = await sourceWithDerivative();
    await getDb(ctx.db)
      .update(imageDerivative)
      .set({
        processorRevision: 1,
        status: "ready",
        key: "synthetic/retained-cutout.png",
        sha256: "e".repeat(64),
        width: 10,
        height: 10,
        contentType: "image/png",
      })
      .where(eq(imageDerivative.id, row.derivativeId));
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "failed", lastError: "Synthetic retry failure" })
      .where(eq(imageProcessingJob.id, row.jobId));
    expect(
      (await loadImageRepresentations(ctx.db, [row.shortcode])).get(
        row.shortcode,
      )?.transparent,
    ).toContain("synthetic/retained-cutout.png");
    expect(
      (
        await getImageProcessingReadProjection(
          ctx.db,
          parseEntityId("image", row.id),
        )
      ).status.cutout,
    ).toBe("ready");
  });

  it("lifts an earlier revision's image again only when asked, keeping its cutout until then", async () => {
    const row = await sourceWithDerivative();
    await getDb(ctx.db)
      .update(imageDerivative)
      .set({
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION - 1,
        status: "ready",
        key: "synthetic/earlier-cutout.png",
        sha256: "e".repeat(64),
        width: 10,
        height: 10,
        contentType: "image/png",
      })
      .where(eq(imageDerivative.id, row.derivativeId));
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({
        state: "ready",
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION - 1,
      })
      .where(eq(imageProcessingJob.id, row.jobId));
    const schedule = async (reidentify?: boolean) =>
      (
        await persistImageProcessingSubmission(ctx.db, {
          id: row.shortcode,
          kinds: ["subject_lift"],
          reidentify,
        })
      ).jobIds;
    const displayed = async () =>
      (await loadImageRepresentations(ctx.db, [row.shortcode])).get(
        row.shortcode,
      )?.transparent;

    expect(await schedule()).toEqual([row.jobId]);
    const rerun = await schedule(true);
    expect(rerun).toHaveLength(1);
    expect(rerun).not.toEqual([row.jobId]);
    expect(await schedule(true)).toEqual(rerun);
    expect(await displayed()).toContain("synthetic/earlier-cutout.png");

    await getDb(ctx.db)
      .insert(imageDerivative)
      .values({
        imageId: parseEntityId("image", row.id),
        purpose: "transparent",
        status: "ready",
        key: "synthetic/current-cutout.png",
        sourceContentHash: hash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        sha256: "f".repeat(64),
        width: 10,
        height: 10,
        contentType: "image/png",
      });
    expect(await displayed()).toContain("synthetic/current-cutout.png");
  });

  it("attempts subject lift for label-only and shared item images", async () => {
    const labelOnly = await source();
    const labelOwner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Label-only image owner" }),
      ctx.actor,
    );
    await insertEntityAttachments(ctx.db, {
      entityId: labelOwner.entityId,
      imageId: parseEntityId("image", labelOnly.id),
      sortOrder: 0,
      purpose: "label",
    });

    expect(
      (
        await persistImageProcessingSubmission(ctx.db, {
          id: labelOnly.shortcode,
          kinds: ["subject_lift"],
        })
      ).jobIds,
    ).toContain(labelOnly.jobId);
    expect(
      await claimImageProcessingJob(ctx.db, {
        jobId: labelOnly.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      }),
    ).toMatchObject({ id: labelOnly.jobId, kind: "subject_lift" });
    const shared = await source();
    const itemOwner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Item image owner" }),
      ctx.actor,
    );
    await insertEntityAttachments(ctx.db, [
      {
        entityId: labelOwner.entityId,
        imageId: parseEntityId("image", shared.id),
        sortOrder: 1,
        purpose: "label",
      },
      {
        entityId: itemOwner.entityId,
        imageId: parseEntityId("image", shared.id),
        sortOrder: 0,
        purpose: "item",
      },
    ]);
    expect(
      await claimImageProcessingJob(ctx.db, {
        jobId: shared.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      }),
    ).toMatchObject({ id: shared.jobId, kind: "subject_lift" });
  });

  it("keeps immutable analysis history and confirmed corrections while refreshing image search", async () => {
    const row = await sourceWithDerivative();
    const imageId = parseEntityId("image", row.id);
    const provider = providerFor(IMAGE_DESCRIPTION_FEATURE.model);
    const inputFingerprint = imageDescriptionInputFingerprint({
      sourceContentHash: hash,
      contentType: "image/jpeg",
      provider,
      model: IMAGE_DESCRIPTION_FEATURE.model,
    });
    const analysis = {
      imageId,
      provider,
      model: IMAGE_DESCRIPTION_FEATURE.model,
      promptRevision: IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
      resultSchemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
      inputFingerprint,
      result: {
        description: "A dark woven garment",
        claims: [
          { text: "Dark woven fabric", evidenceKind: "visual" as const },
        ],
        cutoutEligibility: "eligible" as const,
      },
    };
    await saveImageDescriptionAnalysis(ctx.db, analysis);
    await saveImageDescriptionAnalysis(ctx.db, {
      ...analysis,
      provider: "apple",
      model: "SystemLanguageModel.default",
      inputFingerprint: imageDescriptionInputFingerprint({
        sourceContentHash: hash,
        contentType: "image/jpeg",
        provider: "apple",
        model: "SystemLanguageModel.default",
      }),
      result: { ...analysis.result, description: "Short device description" },
    });
    expect(
      (await loadImageAnalysisSummaries(ctx.db, [row.shortcode])).get(
        row.shortcode,
      )?.description,
    ).toBe(analysis.result.description);
    // Combined consumers must select the same source-fenced description for
    // summaries and rich provenance, including fresh member corrections.
    const initialEvidence = await loadImageAnalysisEvidence(ctx.db, [
      row.shortcode,
    ]);
    expect(initialEvidence.summaries.get(row.shortcode)?.description).toBe(
      analysis.result.description,
    );
    expect(
      initialEvidence.descriptionEvidence.get(row.shortcode),
    ).toMatchObject({
      authority: "model",
      description: analysis.result.description,
      claims: analysis.result.claims,
    });
    expect(
      (await loadSelectedDescriptionEvidence(ctx.db, [row.shortcode])).get(
        row.shortcode,
      ),
    ).toMatchObject({
      authority: "model",
      description: analysis.result.description,
      claims: analysis.result.claims,
      analysis: { provider, model: IMAGE_DESCRIPTION_FEATURE.model },
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "b".repeat(64) })
      .where(eq(image.id, imageId));
    expect(
      (await loadImageAnalysisSummaries(ctx.db, [row.shortcode])).get(
        row.shortcode,
      ),
    ).toBeUndefined();
    const staleEvidence = await loadImageAnalysisEvidence(ctx.db, [
      row.shortcode,
    ]);
    expect(staleEvidence.summaries.get(row.shortcode)).toBeUndefined();
    expect(
      staleEvidence.descriptionEvidence.get(row.shortcode)?.description,
    ).toBeNull();
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, imageId));
    await confirmImageDescription(
      ctx.db,
      {
        imageId: imageId,
        contentHash: "a".repeat(64),
        operationId: crypto.randomUUID(),
        expectedEffectId: null,
        description: "Confirmed navy cotton shirt",
      },
      ctx.actor.userId,
    );
    expect(
      (await loadImageAnalysisSummaries(ctx.db, [row.shortcode])).get(
        row.shortcode,
      )?.description,
    ).toBe("Confirmed navy cotton shirt");
    const correctedEvidence = await loadImageAnalysisEvidence(ctx.db, [
      row.shortcode,
    ]);
    expect(correctedEvidence.summaries.get(row.shortcode)?.description).toBe(
      "Confirmed navy cotton shirt",
    );
    expect(
      correctedEvidence.descriptionEvidence.get(row.shortcode),
    ).toMatchObject({
      authority: "member",
      description: "Confirmed navy cotton shirt",
      claims: [],
      analysis: null,
    });
    expect(
      (await loadSelectedDescriptionEvidence(ctx.db, [row.shortcode])).get(
        row.shortcode,
      ),
    ).toMatchObject({ authority: "member", claims: [], analysis: null });
    await saveImageDescriptionAnalysis(ctx.db, {
      ...analysis,
      result: {
        ...analysis.result,
        description: "A duplicate result must not overwrite history",
      },
    });
    await saveImageDescriptionAnalysis(ctx.db, {
      ...analysis,
      model: "historical-vision-model",
      inputFingerprint: imageDescriptionInputFingerprint({
        sourceContentHash: hash,
        contentType: "image/jpeg",
        provider,
        model: "historical-vision-model",
      }),
      result: { ...analysis.result, description: "Historical output" },
    });
    const projection = await getImageProcessingReadProjection(ctx.db, imageId);
    expect(projection.analyses).toHaveLength(3);
    expect(
      projection.analyses.find((entry) => entry.preferred)?.result.description,
    ).toBe(analysis.result.description);
    expect(projection.correction?.description).toBe(
      "Confirmed navy cotton shirt",
    );
    expect(projection.status.cutout).toBe("pending");
    await drainDerivedRefreshFrontier(ctx.db);
    const documents = await getDb(ctx.db)
      .select()
      .from(searchDocument)
      .where(eq(searchDocument.entityId, imageId));
    expect(documents).toHaveLength(1);
    expect(documents[0]?.imageText).toContain("Confirmed navy cotton shirt");
    expect(documents[0]?.imageText).not.toContain(analysis.result.description);
    expect(documents[0]?.imageText).not.toContain("Historical output");
    // Evaluation history must not evict the current cloud policy from a bounded read.
    await getDb(ctx.db)
      .insert(aiAnalysis)
      .values(
        Array.from({ length: 22 }, (_, index) => ({
          entityKind: "image" as const,
          entityId: imageId,
          feature: IMAGE_DESCRIPTION_FEATURE.feature,
          provider: "evaluation",
          model: `evaluation-${index}`,
          promptVersion: String(IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION),
          resultSchemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
          inputFingerprint: `evaluation-${index}`,
          createdAt: new Date(Date.now() + (index + 1) * 1000),
          result: { ...analysis.result, description: `Evaluation ${index}` },
        })),
      );
    const bounded = await getImageProcessingReadProjection(ctx.db, imageId);
    expect(bounded.analyses.length).toBeLessThanOrEqual(20);
    expect(
      bounded.analyses.find((entry) => entry.preferred)?.result.description,
    ).toBe(analysis.result.description);
    // Invalid rows consume raw history slots; older evaluation rows must not
    // refill them, while the preferred current-source result stays visible.
    await getDb(ctx.db)
      .update(aiAnalysis)
      .set({ result: {} })
      .where(inArray(aiAnalysis.model, ["evaluation-20", "evaluation-21"]));
    const malformed = await getImageProcessingReadProjection(ctx.db, imageId);
    expect(malformed.analyses).toHaveLength(19);
    expect(
      malformed.analyses.find((entry) => entry.preferred)?.result.description,
    ).toBe(analysis.result.description);
    const descriptions = malformed.analyses.map(
      (entry) => entry.result.description,
    );
    expect(descriptions).not.toContain("Evaluation 0");
    expect(descriptions).not.toContain("Evaluation 1");
  });

  it("retires image search and removes its description from an attached owner on delete", async () => {
    const row = await source();
    const imageId = parseEntityId("image", row.id);
    const owner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Search owner" }),
      ctx.actor,
    );
    await insertEntityAttachments(ctx.db, {
      entityId: owner.entityId,
      imageId,
      sortOrder: 0,
    });
    await confirmImageDescription(
      ctx.db,
      {
        imageId: imageId,
        contentHash: "a".repeat(64),
        operationId: crypto.randomUUID(),
        expectedEffectId: null,
        description: "Confirmed searchable cobalt textile",
      },
      ctx.actor.userId,
    );
    await drainDerivedRefreshFrontier(ctx.db);
    const before = await getDb(ctx.db)
      .select()
      .from(searchDocument)
      .where(eq(searchDocument.entityId, owner.entityId));
    expect(before[0]?.imageText).toContain(
      "Confirmed searchable cobalt textile",
    );

    await deleteImages(ctx.db, [imageId]);
    await drainDerivedRefreshFrontier(ctx.db);

    const ownerDocuments = await getDb(ctx.db)
      .select()
      .from(searchDocument)
      .where(eq(searchDocument.entityId, owner.entityId));
    expect(ownerDocuments[0]?.imageText).not.toContain(
      "Confirmed searchable cobalt textile",
    );
    const imageDocuments = await getDb(ctx.db)
      .select()
      .from(searchDocument)
      .where(eq(searchDocument.entityId, imageId));
    expect(imageDocuments[0]?.deletedAt).toBeInstanceOf(Date);
  });

  it("retains leased output cleanup after deleting the original and rejects a late result", async () => {
    const row = await source();
    const lease = await claimImageProcessingJob(ctx.db, {
      jobId: row.jobId,
      kinds: ["subject_lift"],
      leaseMs: 60000,
    });
    if (!lease?.derivativeKey) throw new Error("Expected output lease");
    const removed = await deleteImages(ctx.db, [
      parseEntityId("image", row.id),
    ]);
    expect(removed.deletedKeys).toContain(lease.derivativeKey);
    const orphans = await getDb(ctx.db)
      .select()
      .from(imageProcessingOrphan)
      .where(eq(imageProcessingOrphan.key, lease.derivativeKey));
    expect(orphans).toHaveLength(1);
    expect(
      await completeImageProcessingJob(ctx.db, {
        result: {
          jobId: row.jobId,
          attemptId: lease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "subject_lift",
            status: "skipped",
            reason: "no_subject",
          },
        },
      }),
    ).toEqual({ adopted: false, orphanKey: null });
    expect(
      (await loadImageRepresentations(ctx.db, [row.shortcode])).has(
        row.shortcode,
      ),
    ).toBe(false);
  });

  it("rolls back failed Apple analysis publication and adopts the replay once", async () => {
    const row = await source();
    const imageId = parseEntityId("image", row.id);
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId,
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected Apple job");
    const lease = await claimImageProcessingJob(ctx.db, {
      jobId,
      kinds: ["describe_image"],
      leaseMs: 60000,
    });
    if (!lease) throw new Error("Expected Apple lease");
    const result = {
      jobId,
      attemptId: lease.attemptId,
      completedAt: new Date().toISOString(),
      outcome: {
        kind: "describe_image" as const,
        status: "completed" as const,
        description: {
          description: "An isolated test object",
          claims: [],
          cutoutEligibility: "eligible" as const,
        },
        runtime: { platform: "macos" as const, model: "test-apple" },
      },
    };
    const appleAnalysis = {
      provider: "apple",
      model: "test-apple",
      promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
      resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
      inputFingerprint: "apple-test-input",
    };
    // A storage failure after the job update must roll the entire adoption back.
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "AiAnalysis" ADD CONSTRAINT "test_apple_adoption" CHECK (model <> 'test-rejected-apple')`,
    );
    await expect(
      completeImageProcessingJob(ctx.db, {
        result,
        appleAnalysis: { ...appleAnalysis, model: "test-rejected-apple" },
      }),
    ).rejects.toThrow(/check constraint|Failed query/);
    const [pending] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    expect(pending?.state).toBe("pending");
    expect(
      (await completeImageProcessingJob(ctx.db, { result, appleAnalysis }))
        .adopted,
    ).toBe(true);
    expect(
      (await completeImageProcessingJob(ctx.db, { result, appleAnalysis }))
        .adopted,
    ).toBe(false);
    const analyses = await getDb(ctx.db)
      .select()
      .from(aiAnalysis)
      .where(eq(aiAnalysis.entityId, imageId));
    expect(analyses).toHaveLength(1);
    expect(analyses[0]?.result).toEqual(result.outcome.description);
  });

  // Negative cutout evidence remains current until the input changes.
  // Processing failures can still be retried.
  it.each(["no_subject", "not_suitable"] as const)(
    "retains %s as accepted evidence and keeps real failures retryable",
    async (reason) => {
      const row = await source();
      const lease = await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      });
      if (!lease) throw new Error("Expected lease");
      await completeImageProcessingJob(ctx.db, {
        result: {
          jobId: row.jobId,
          attemptId: lease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "subject_lift",
            status: "skipped",
            reason,
          },
        },
      });
      expect(
        (await loadImageRepresentations(ctx.db, [row.shortcode])).get(
          row.shortcode,
        )?.transparent,
      ).toBeNull();
      const [skipped] = await getDb(ctx.db)
        .select()
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.id, row.jobId));
      expect(skipped).toMatchObject({
        state: "skipped",
        lastError: reason,
        result: { kind: "subject_lift", status: "skipped", reason },
      });
      const [execution] = await readImageExecutions(ctx.db, row.jobId);
      expect(execution).toMatchObject({ state: "completed", leaseToken: null });
      const [attempt] = await getDb(ctx.db)
        .select()
        .from(imageExecutionReceipts)
        .where(eq(imageExecutionReceipts.id, lease.attemptId));
      expect(attempt).toMatchObject({ state: "skipped", error: reason });
      expect(await scheduleLift(parseEntityId("image", row.id), hash)).toBe(
        row.jobId,
      );
      expect(
        await claimImageProcessingJob(ctx.db, {
          jobId: row.jobId,
          kinds: ["subject_lift"],
          leaseMs: 60_000,
        }),
      ).toBeNull();
      expect(
        await retryImageProcessingNow(ctx.db, {
          imageId: parseEntityId("image", row.id),
        }),
      ).toEqual([]);
      expect(
        (
          await getDb(ctx.db)
            .select()
            .from(imageExecutionReceipts)
            .where(eq(imageExecutionReceipts.id, lease.attemptId))
        )[0],
      ).toEqual(attempt);
      const replacementHash = "b".repeat(64);
      await getDb(ctx.db)
        .update(image)
        .set({ sha256: replacementHash })
        .where(eq(image.id, row.id));
      const changed = await scheduleLift(
        parseEntityId("image", row.id),
        replacementHash,
      );
      expect(changed).not.toBe(row.jobId);
      expect(changed).not.toBeNull();
      const revised = await createImageProcessingJob(ctx.db, {
        imageId: parseEntityId("image", row.id),
        kind: "subject_lift",
        sourceContentHash: replacementHash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION + 1,
      });
      expect(revised).not.toBeNull();
      expect(revised).toBe(changed);
      const failed = await source();
      const failedLease = await claimImageProcessingJob(ctx.db, {
        jobId: failed.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60000,
      });
      if (!failedLease?.derivativeKey || !failedLease.derivativeId)
        throw new Error("Expected output lease");
      await completeImageProcessingJob(ctx.db, {
        orphanOutputKey: failedLease.derivativeKey,
        result: {
          jobId: failed.jobId,
          attemptId: failedLease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "subject_lift",
            status: "failed",
            reason: "Invalid output",
            retryable: false,
          },
        },
      });
      expect(
        (
          await getImageProcessingReadProjection(
            ctx.db,
            parseEntityId("image", failed.id),
          )
        ).status.cutout,
      ).toBe("failed");
      const retired = await getDb(ctx.db)
        .select()
        .from(imageProcessingOrphan)
        .where(eq(imageProcessingOrphan.key, failedLease.derivativeKey));
      expect(retired).toHaveLength(1);
      // A deterministic refusal needs attention immediately.
      expect(
        (
          await imageScaffold.read(ctx.db, {
            filters: { processingIssue: "failed" },
            sorts: [],
            pagination: {
              pageIndex: 0,
              pageSize: 100,
            },
          })
        ).data,
      ).toMatchObject([{ id: failed.shortcode }]);
      await updateImageExecution(ctx.db, failed.jobId, {
        failures: 12,
      });
      const problems = await imageScaffold.read(ctx.db, {
        filters: { processingIssue: "failed" },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 100 },
      });
      expect(problems.data.map((item) => item.id)).toEqual([failed.shortcode]);
      expect(problems.data[0]?.processingIssue).toBe("failed");
      await expect(
        getDb(ctx.db)
          .update(imageDerivative)
          .set({
            status: "ready",
            contentType: null,
            width: 1,
            height: 1,
            sha256: hash,
          })
          .where(eq(imageDerivative.id, failedLease.derivativeId)),
      ).rejects.toThrow(/check constraint|Failed query/);
    },
  );

  it("gates automatic subject lift to catalog items and persists Vision mask quality metrics", async () => {
    const hash = "f".repeat(64);
    const makeUploaded = async (
      overrides: Partial<{
        source: "own" | "screenshot" | "catalog";
        useOriginal: boolean;
      }> = {},
    ) => {
      const created = await createUploadedImageRecord(ctx.db, {
        key: `images/${crypto.randomUUID()}.jpg`,
        filename: "gate-test.jpg",
        contentType: "image/jpeg",
        size: 120,
      });
      await getDb(ctx.db)
        .update(image)
        .set({
          sha256: hash,
          useOriginal: overrides.useOriginal ?? false,
          ...(overrides.source ? { source: overrides.source } : {}),
        })
        .where(eq(image.id, created.id));
      return created;
    };

    const gardenLocation = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic lift gate bed", type: "bed" }),
      ctx.actor,
    );
    const gardenEntryImg = await makeUploaded();
    const gardenEntryRow = await insertWithShortcode(ctx.db, "gardenEntry", {
      locationId: gardenLocation.entityId,
      kind: "note",
      observedOn: "2026-08-01",
    });
    await insertEntityAttachments(ctx.db, {
      entityId: gardenEntryRow.id,
      imageId: gardenEntryImg.id,
    });

    const screenshotProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic screenshot product" }),
      ctx.actor,
    );
    const screenshotImg = await makeUploaded({ source: "screenshot" });
    await insertEntityAttachments(ctx.db, {
      entityId: screenshotProduct.entityId,
      imageId: screenshotImg.id,
      purpose: "item",
    });

    const labelImg = await makeUploaded();
    await insertEntityAttachments(ctx.db, {
      entityId: screenshotProduct.entityId,
      imageId: labelImg.id,
      purpose: "label",
    });

    const eligibleImg = await makeUploaded({ source: "own" });
    await insertEntityAttachments(ctx.db, {
      entityId: screenshotProduct.entityId,
      imageId: eligibleImg.id,
      purpose: "item",
    });

    for (const img of [gardenEntryImg, screenshotImg, labelImg]) {
      const ids = await ensureCurrentImageWork(
        ctx.db,
        img.id,
        hash,
        undefined,
        ["subject_lift"],
        { automatic: true },
      );
      expect(ids).toEqual([]);
    }

    const eligibleIds = await ensureCurrentImageWork(
      ctx.db,
      eligibleImg.id,
      hash,
      undefined,
      ["subject_lift"],
      { automatic: true },
    );
    expect(eligibleIds).toHaveLength(1);

    // Attaching a batch must reuse the existing eligible job, create the
    // other eligible job once, and leave labels and screenshots untouched.
    const anotherEligible = await makeUploaded({ source: "own" });
    await insertEntityAttachments(ctx.db, {
      entityId: screenshotProduct.entityId,
      imageId: anotherEligible.id,
      purpose: "item",
    });
    const automaticBatch = [
      eligibleImg.id,
      anotherEligible.id,
      labelImg.id,
      screenshotImg.id,
    ];
    const batchIds = await scheduleAutomaticSubjectLiftIfEligible(
      ctx.db,
      automaticBatch,
    );
    expect(batchIds).toHaveLength(2);
    expect(batchIds).toContain(eligibleIds[0]);
    const replayed = await scheduleAutomaticSubjectLiftIfEligible(
      ctx.db,
      automaticBatch,
    );
    expect([...replayed].sort()).toEqual([...batchIds].sort());
    const batchJobs = await getDb(ctx.db)
      .select({ imageId: imageProcessingJob.imageId })
      .from(imageProcessingJob)
      .where(inArray(imageProcessingJob.id, batchIds));
    expect(batchJobs.map((job) => job.imageId).sort()).toEqual(
      [eligibleImg.id, anotherEligible.id].sort(),
    );

    const lease = await claimImageProcessingJob(ctx.db, {
      jobId: eligibleIds[0]!,
      kinds: ["subject_lift"],
      leaseMs: 60000,
    });
    expect(lease).not.toBeNull();
    const maskMetrics = {
      foregroundShare: 0.42,
      dominantInstanceShare: 0.91,
      edgeContactShare: 0.12,
      instanceCount: 1,
      rejectionReason: null,
    };
    await completeImageProcessingJob(ctx.db, {
      verifiedDerivative: {
        contentType: "image/png",
        sha256: "e".repeat(64),
        width: 200,
        height: 200,
      },
      result: {
        jobId: eligibleIds[0]!,
        attemptId: lease!.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "subject_lift",
          status: "completed",
          contentType: "image/png",
          sha256: "e".repeat(64),
          width: 200,
          height: 200,
          maskMetrics,
        },
      },
    });
    const [persisted] = await getDb(ctx.db)
      .select({ maskMetrics: imageDerivative.maskMetrics })
      .from(imageDerivative)
      .where(eq(imageDerivative.imageId, eligibleImg.id));
    expect(persisted?.maskMetrics).toEqual(maskMetrics);
  });

  it("announces imageStatus on claims, releases, skips and descriptions, and imagePicture only when a cutout changes pixels", async () => {
    const row = await source();
    const imageId = parseEntityId("image", row.id);
    const describeJobId = await createImageProcessingJob(ctx.db, {
      imageId,
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!describeJobId) throw new Error("Expected describe job");
    const [liftJobRow] = await getDb(ctx.db)
      .select({ shortcode: imageProcessingJob.shortcode })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, row.jobId));
    const [describeJobRow] = await getDb(ctx.db)
      .select({ shortcode: imageProcessingJob.shortcode })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, describeJobId));

    const messages: DatabaseChanges[] = [];
    setCfEnv(
      fromPartial<Env>({
        DB_FRESHNESS: {
          getByName: () => ({
            publishChanges: async (changes: DatabaseChanges) => {
              messages.push(changes);
            },
          }),
        },
      }),
    );
    try {
      // 1. Describe claim and completion emit imageJob + imageStatus only.
      const describeLease = await claimImageProcessingJob(ctx.db, {
        jobId: describeJobId,
        kinds: ["describe_image"],
        leaseMs: 60_000,
      });
      if (!describeLease) throw new Error("Expected describe lease");
      expect(messages.at(-1)).toEqual({
        imageJob: [describeJobRow?.shortcode],
        imageStatus: [row.shortcode],
      });

      const beforeDescribe = messages.length;
      const describeDone = await completeImageProcessingJob(ctx.db, {
        result: {
          jobId: describeJobId,
          attemptId: describeLease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "describe_image",
            status: "completed",
            description: {
              description: "Synthetic ceramic bowl on a table",
              claims: [
                { text: "Ceramic bowl", evidenceKind: "visual" as const },
              ],
              cutoutEligibility: "eligible",
            },
            runtime: {
              platform: "cloud",
              model: "synthetic-model",
            },
          },
        },
        cloudAnalysis: {
          provider: "openai",
          model: "synthetic-model",
          promptRevision: IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
          resultSchemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
          inputFingerprint: imageDescriptionInputFingerprint({
            sourceContentHash: hash,
            contentType: "image/jpeg",
            provider: "openai",
            model: "synthetic-model",
          }),
        },
      });
      expect(describeDone.adopted).toBe(true);
      expect(messages.slice(beforeDescribe).at(-1)).toEqual({
        imageJob: [describeJobRow?.shortcode],
        imageStatus: [row.shortcode],
      });

      // 2. Subject-lift claim and release emit imageJob + imageStatus (no imagePicture).
      const firstLift = await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60_000,
      });
      if (!firstLift) throw new Error("Expected subject-lift lease");
      expect(messages.at(-1)).toEqual({
        imageJob: [liftJobRow?.shortcode],
        imageStatus: [row.shortcode],
      });

      const beforeRelease = messages.length;
      await releaseImageFixture(ctx.db, row.jobId);
      expect(messages.slice(beforeRelease).at(-1)).toEqual({
        imageJob: [liftJobRow?.shortcode],
        imageStatus: [row.shortcode],
      });

      // 3. Subject-lift completion writes a ready cutout and adds imagePicture.
      const secondLift = await claimImageProcessingJob(ctx.db, {
        jobId: row.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60_000,
      });
      if (!secondLift) throw new Error("Expected second subject-lift lease");
      const liftDone = await completeImageProcessingJob(ctx.db, {
        verifiedDerivative: {
          contentType: "image/png",
          sha256: "f".repeat(64),
          width: 128,
          height: 128,
        },
        result: {
          jobId: row.jobId,
          attemptId: secondLift.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "subject_lift",
            status: "completed",
            contentType: "image/png",
            sha256: "f".repeat(64),
            width: 128,
            height: 128,
          },
        },
      });
      expect(liftDone.adopted).toBe(true);
      expect(messages.at(-1)).toEqual({
        imageJob: [liftJobRow?.shortcode],
        imageStatus: [row.shortcode],
        imagePicture: [row.shortcode],
      });

      // 4. Negative subject-lift skip on another image emits imageStatus only.
      const skippedRow = await source();
      const [skippedJobRow] = await getDb(ctx.db)
        .select({ shortcode: imageProcessingJob.shortcode })
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.id, skippedRow.jobId));
      const skippedLease = await claimImageProcessingJob(ctx.db, {
        jobId: skippedRow.jobId,
        kinds: ["subject_lift"],
        leaseMs: 60_000,
      });
      if (!skippedLease) throw new Error("Expected skipped lease");
      const beforeSkip = messages.length;
      const skipDone = await completeImageProcessingJob(ctx.db, {
        result: {
          jobId: skippedRow.jobId,
          attemptId: skippedLease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "subject_lift",
            status: "skipped",
            reason: "no_subject",
          },
        },
      });
      expect(skipDone.adopted).toBe(true);
      expect(messages.slice(beforeSkip).at(-1)).toEqual({
        imageJob: [skippedJobRow?.shortcode],
        imageStatus: [skippedRow.shortcode],
      });

      // 5. Direct description analysis save emits imageStatus only.
      await saveImageDescriptionAnalysis(ctx.db, {
        imageId,
        provider: "apple",
        model: "synthetic-apple",
        promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
        resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
        inputFingerprint: imageDescriptionInputFingerprint({
          sourceContentHash: hash,
          contentType: "image/jpeg",
          provider: "apple",
          model: "synthetic-apple",
        }),
        result: {
          description: "Synthetic ceramic bowl",
          claims: [{ text: "Ceramic bowl", evidenceKind: "visual" as const }],
          cutoutEligibility: "eligible",
        },
      });
      expect(messages.at(-1)).toEqual({
        imageStatus: [row.shortcode],
      });

      // None of the processing-only notifications emit broad image or relatedData.
      for (const change of messages) {
        expect(change).not.toHaveProperty("image");
        expect(change).not.toHaveProperty("relatedData");
      }
    } finally {
      setCfEnv(undefined);
    }
  });
});
