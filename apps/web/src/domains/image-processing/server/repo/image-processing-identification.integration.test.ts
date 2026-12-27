import { readFileSync } from "node:fs";

import { type ImageJobId, parseEntityId } from "@cubby/schemas/identifiers";
import {
  IMAGE_IDENTIFICATION_MODEL,
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
  imageIdentificationResult,
} from "@cubby/schemas/image-identification";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { appendExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipt-write";
import {
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import {
  readImageExecutions,
  releaseImageFixture,
} from "~/domains/image-processing/server/testing/image-execution.fixtures";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { getVerifiedImageRendition } from "~/domains/image/server/repo/image-identification";
import type { DatabaseChanges } from "~/lib/doorbell";
import { identifyMedia } from "~/server/ai/run-feature";
import { setCfEnv } from "~/server/cf-env";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { getDb } from "~/server/db/helpers/core";
import { aiAnalysis, image, imageProcessingJob } from "~/server/db/schema";
import * as externalFetch from "~/server/external-fetch";

import {
  claimImageProcessingJob,
  completeImageProcessingJob,
  getImageProcessingReadProjection,
} from "./image-processing";
import { assignImageProcessingExecutor } from "./image-processing-history";
import { persistImageProcessingSubmission } from "./image-processing-submission";

// Device absence, unavailable descriptions, stale sources/leases, and failed
// analysis insertion must not block Clef or adopt unaccepted observations.
describe("independent durable image identification", () => {
  const ctx = withTestDb();
  const hash = "a".repeat(64);

  async function setup() {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "sample.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, row.id));
    await persistImageProcessingSubmission(ctx.db, {
      id: row.shortcode,
      kinds: ["describe_image", "identify_image"],
    });
    const jobs = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, parseEntityId("image", row.id)));
    const identification = jobs.find((job) => job.kind === "identify_image");
    const cloud = jobs.find(
      (job) => job.processorRevision === IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    );
    if (!identification || !cloud)
      throw new Error("Missing independent baseline jobs");
    return { row, identification, cloud };
  }

  async function lease(jobId: ImageJobId) {
    const claimed = await claimImageProcessingJob(ctx.db, {
      jobId,
      kinds: ["identify_image"],
      leaseMs: 60_000,
    });
    if (!claimed) throw new Error("Missing identification lease");
    await assignImageProcessingExecutor(ctx.db, {
      jobId,
      attemptId: claimed.attemptId,
      executor: {
        kind: "cloud",
        deviceId: null,
        name: "cloudflare",
        platform: "cloud",
        appVersion: null,
        osVersion: null,
      },
    });
    return claimed;
  }

  function completion(jobId: ImageJobId, attemptId: string) {
    return {
      result: {
        jobId,
        attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "identify_image" as const,
          status: "completed" as const,
          identification: imageIdentificationResult.parse({
            subject: "single_object",
            category: null,
            outcome: "no_candidates",
            candidates: [],
            considered: 0,
            truncated: false,
          }),
        },
      },
      identificationAnalysis: {
        provider: "cloudflare",
        model: IMAGE_IDENTIFICATION_MODEL,
        promptRevision: IMAGE_IDENTIFICATION_PROMPT_REVISION,
        resultSchemaRevision: IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
        inputFingerprint: JSON.stringify({ sourceContentHash: hash }),
      },
      runtime: {
        provider: "cloudflare",
        model: IMAGE_IDENTIFICATION_MODEL,
        feature: "image-identification",
      },
    };
  }

  it("claims Clef independently of the cloud description", async () => {
    const { row, identification, cloud } = await setup();
    expect(identification.processorRevision).toBe(
      IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
    );
    expect(await readImageExecutions(ctx.db, identification.id)).toMatchObject([
      { kind: "cloud" },
    ]);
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
      const claimed = await lease(identification.id);
      expect(
        (
          await completeImageProcessingJob(
            ctx.db,
            completion(identification.id, claimed.attemptId),
          )
        ).adopted,
      ).toBe(true);
      expect(messages.at(-1)).toEqual({
        imageJob: [identification.shortcode],
        imageStatus: [row.shortcode],
      });
    } finally {
      setCfEnv(undefined);
    }
    const rows = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(
        and(
          eq(imageProcessingJob.imageId, identification.imageId),
          eq(imageProcessingJob.kind, "describe_image"),
        ),
      );
    expect(rows.find((job) => job.id === cloud.id)).toMatchObject({
      state: "pending",
      attempts: 0,
    });
  });

  it("runs an earlier model's finished identification again only when asked", async () => {
    const { row, identification } = await setup();
    const imageId = parseEntityId("image", row.id);
    const outdated = IMAGE_IDENTIFICATION_PROCESSOR_REVISION + 1;
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "ready", processorRevision: outdated })
      .where(eq(imageProcessingJob.id, identification.id));
    const schedule = async (reidentify?: boolean) =>
      (
        await persistImageProcessingSubmission(ctx.db, {
          id: row.shortcode,
          kinds: ["identify_image"],
          reidentify,
        })
      ).jobIds;
    const state = async () =>
      (await getImageProcessingReadProjection(ctx.db, imageId)).status
        .identification;

    expect(await schedule()).toEqual([identification.id]);
    expect(await state()).toBe("ready");

    const rerun = await schedule(true);
    expect(rerun).toHaveLength(1);
    expect(rerun).not.toEqual([identification.id]);
    expect(await state()).toBe("pending");
    // Asking twice waits for the same job.
    expect(await schedule(true)).toEqual(rerun);

    const claimed = await lease(rerun[0]!);
    expect(
      (
        await completeImageProcessingJob(
          ctx.db,
          completion(rerun[0]!, claimed.attemptId),
        )
      ).adopted,
    ).toBe(true);
    // The current model's answer is reused.
    expect(await schedule(true)).toEqual(rerun);
  });

  it("adopts the result of a job queued before the model changed", async () => {
    const { identification } = await setup();
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ processorRevision: IMAGE_IDENTIFICATION_PROCESSOR_REVISION + 1 })
      .where(eq(imageProcessingJob.id, identification.id));
    const claimed = await lease(identification.id);
    expect(
      (
        await completeImageProcessingJob(
          ctx.db,
          completion(identification.id, claimed.attemptId),
        )
      ).adopted,
    ).toBe(true);
  });

  it("reuses only a verified snapshot for the current source, never staging or old source bytes", async () => {
    const { row, cloud } = await setup();
    const imageId = parseEntityId("image", row.id);
    const inputKey = `tests/${crypto.randomUUID()}.jpg`;
    const attempt = await appendExecutionReceipt(ctx.db, {
      id: crypto.randomUUID(),
      jobId: cloud.id,
      patch: {
        number: 1,
        state: "ready",
        inputKey,
        diagnostics: {
          sourceHash: hash,
          normalizationRevision: 1,
          renditionKey: "staging-key",
          renditionHash: "b".repeat(64),
        },
      },
    });
    expect(await getVerifiedImageRendition(ctx.db, imageId)).toBeNull();
    await appendExecutionReceipt(ctx.db, {
      id: attempt.id,
      jobId: cloud.id,
      patch: {
        diagnostics: {
          sourceHash: hash,
          normalizationRevision: 1,
          renditionKey: inputKey,
          renditionHash: "b".repeat(64),
        },
      },
    });
    expect(await getVerifiedImageRendition(ctx.db, imageId)).toEqual({
      key: inputKey,
      sha256: "b".repeat(64),
    });
    expect(
      await getVerifiedImageRendition(ctx.db, {
        sourceKey: row.key,
        sourceHash: hash,
      }),
    ).toEqual({ key: inputKey, sha256: "b".repeat(64) });
    expect(
      await getVerifiedImageRendition(ctx.db, {
        sourceKey: row.key,
        sourceHash: "d".repeat(64),
      }),
    ).toBeNull();
    const avif = readFileSync(
      new URL(
        "../../../../../tests/e2e/fixtures/synthetic-white.avif",
        import.meta.url,
      ),
    );
    const jpeg = readFileSync(
      new URL(
        "../../../../../tests/e2e/fixtures/synthetic-white.jpg",
        import.meta.url,
      ),
    );
    const sourceHash = await sha256Hex(avif);
    const renditionHash = await sha256Hex(jpeg);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: sourceHash, contentType: "image/avif" })
      .where(eq(image.id, imageId));
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ sourceContentHash: sourceHash })
      .where(eq(imageProcessingJob.imageId, imageId));
    await appendExecutionReceipt(ctx.db, {
      id: attempt.id,
      jobId: cloud.id,
      patch: {
        diagnostics: {
          sourceHash,
          normalizationRevision: 1,
          renditionKey: inputKey,
          renditionHash,
        },
      },
    });
    const fetch = vi
      .spyOn(externalFetch, "fetchExternalResponse")
      .mockImplementation(async (url) => {
        if (url === getR2PublicUrl(row.key)) return new Response(avif);
        if (url === getR2PublicUrl(inputKey)) return new Response(jpeg);
        throw new Error(
          "Synthetic evidence must not be re-encoded by the image edge",
        );
      });
    try {
      const prepared = await identifyMedia(
        {
          systemPrompts: [],
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image",
                  source: { type: "url", value: getR2PublicUrl(row.key) },
                },
              ],
            },
          ],
        },
        ctx.db,
      );
      expect(prepared.sent.messages[0]?.content).toEqual([
        {
          type: "image",
          source: {
            type: "inline",
            value: jpeg.toString("base64"),
            mimeType: "image/jpeg",
          },
        },
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
      fetch.mockImplementation(
        async (url) =>
          new Response(
            url === getR2PublicUrl(row.key)
              ? avif
              : Buffer.concat([jpeg, Buffer.from("synthetic tampering")]),
          ),
      );
      await expect(
        identifyMedia(
          {
            systemPrompts: [],
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image",
                    source: { type: "url", value: getR2PublicUrl(row.key) },
                  },
                ],
              },
            ],
          },
          ctx.db,
        ),
      ).rejects.toThrow(
        "Retained AI image bytes do not match their recorded hash",
      );
    } finally {
      fetch.mockRestore();
    }
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "c".repeat(64) })
      .where(eq(image.id, imageId));
    expect(await getVerifiedImageRendition(ctx.db, imageId)).toBeNull();
  });

  it("rolls back failed analysis persistence and retains existing observations after replay", async () => {
    const { row, identification } = await setup();
    const imageId = parseEntityId("image", row.id);
    await getDb(ctx.db)
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: imageId,
        feature: "image-description",
        provider: "apple",
        model: "synthetic-apple",
        promptVersion: "1",
        resultSchemaRevision: 1,
        inputFingerprint: "existing-observation",
        result: {
          description: "Synthetic retained observation",
          claims: [],
          cutoutEligibility: "review",
        },
      });
    const claimed = await lease(identification.id);
    const input = completion(identification.id, claimed.attemptId);
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "AiAnalysis" ADD CONSTRAINT test_identification_adoption CHECK (feature <> 'image-identification')`,
    );
    await expect(completeImageProcessingJob(ctx.db, input)).rejects.toThrow(
      /check constraint|Failed query/,
    );
    const [unadopted] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, identification.id));
    expect(unadopted).toMatchObject({
      state: "pending",
      attemptId: claimed.attemptId,
    });
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "AiAnalysis" DROP CONSTRAINT test_identification_adoption`,
    );
    expect((await completeImageProcessingJob(ctx.db, input)).adopted).toBe(
      true,
    );
    expect((await completeImageProcessingJob(ctx.db, input)).adopted).toBe(
      false,
    );
    const analyses = await getDb(ctx.db)
      .select()
      .from(aiAnalysis)
      .where(eq(aiAnalysis.entityId, imageId));
    expect(analyses).toHaveLength(2);
    expect(
      analyses.find((analysis) => analysis.feature === "image-description")
        ?.inputFingerprint,
    ).toBe("existing-observation");
    expect(
      analyses.find((analysis) => analysis.feature === "image-identification"),
    ).toMatchObject({
      result: input.result.outcome.identification,
      runtime: input.runtime,
    });
  });

  // Waiting for the Image row must not let an expired result become an accepted observation.
  it.each(["source", "lease", "revision", "upload-status"] as const)(
    "rejects a stale %s without storing an observation",
    async (stale) => {
      const { row, identification } = await setup();
      const claimed = await lease(identification.id);
      if (stale === "upload-status")
        await getDb(ctx.db)
          .update(image)
          .set({ status: "FAILED" })
          .where(eq(image.id, row.id));
      if (stale === "source")
        await getDb(ctx.db)
          .update(image)
          .set({ sha256: "b".repeat(64) })
          .where(eq(image.id, row.id));
      // An expired lease alone is still adoptable; a newer claim is stale.
      if (stale === "lease") {
        await releaseImageFixture(ctx.db, identification.id);
        await lease(identification.id);
      }
      if (stale === "revision")
        await getDb(ctx.db)
          .update(imageProcessingJob)
          .set({
            processorRevision: IMAGE_IDENTIFICATION_PROCESSOR_REVISION + 1,
          })
          .where(eq(imageProcessingJob.id, identification.id));
      expect(
        (
          await completeImageProcessingJob(
            ctx.db,
            completion(identification.id, claimed.attemptId),
          )
        ).adopted,
      ).toBe(false);
      expect(
        await getDb(ctx.db)
          .select()
          .from(aiAnalysis)
          .where(eq(aiAnalysis.entityId, row.id)),
      ).toHaveLength(0);
    },
  );
});
