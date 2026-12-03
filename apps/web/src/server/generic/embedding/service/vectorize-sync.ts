import { embeddingArtifactState } from "@cubby/schemas/derived-refresh";
import { z } from "zod";

import { nextMailCheck } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { vectorPayloadHash } from "~/server/generic/embedding/repo/embedding-artifact";
import { recordEmbeddingDeletions } from "~/server/generic/embedding/repo/embedding-cleanup";
import { embeddingTextHash } from "~/server/generic/embedding/repo/semantic/hash";
import {
  loadVectorDocument,
  settleCoveredVectorPasses,
  retainedVectorArtifact,
  lockVectorDocument,
  stageVectorArtifact,
  recordVectorUpload,
  selectVisibleVector,
  retiredVectorIds,
  vectorLookupClaim,
} from "~/server/generic/embedding/repo/vectorize-sync";
import {
  withPassPageTransaction,
  type Claim,
  type Pass,
  type PassResult,
} from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";
import { productionEmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";

const syncCursor = z
  .object({
    entityId: z.uuid(),
    sourceHash: z.string(),
    verifySelected: z.boolean().optional(),
    visibilityChecks: z.number().int().nonnegative().optional(),
  })
  .nullable();
/** The Pass owns remote effects; repositories only publish their fenced receipts. */
export async function syncVectorize(
  db: Database,
  raw: Parameters<Pass["run"]>[1],
  claim: Claim,
  port = productionEmbeddingRefreshPort,
): Promise<PassResult> {
  const cursor = syncCursor.parse(raw);
  if (!port.configured())
    throw new WorkDeferredError(
      "Semantic embeddings and Vectorize must be configured",
      nextMailCheck(),
      "provider_capacity",
      "configuration",
    );
  if (cursor) {
    const config = port.config();
    const current = await loadVectorDocument(db, cursor, config);
    if (!current || (current.selected && !cursor.verifySelected)) {
      await withPassPageTransaction(
        db,
        async (tx) => {
          await claim.fence(tx);
          await settleCoveredVectorPasses(tx, config);
        },
        claim,
        1_000,
        2_000,
      );
      return { cursor: raw, done: true };
    }
    const { doc, selected } = current;
    if (selected) {
      const [remote] = await port.vectorStore.getByIds([selected.id]);
      if (
        remote &&
        (await vectorPayloadHash(remote.values)) === selected.vectorHash
      )
        return { cursor: raw, done: true };
    }
    const hash = await embeddingTextHash({
      entityKind: doc.entityKind,
      ...config,
      text: doc.semanticText,
    });
    const { embeddingAsk } = await import("~/server/generic/embedding/module");
    const { withAsk, queueAsk, claimExternalAsk, settleExternalAsk } =
      await import("~/server/kernel/api");
    const input = {
      entityId: doc.entityId,
      entityKind: doc.entityKind,
      sourceHash: doc.sourceHash,
      text: doc.semanticText,
    };
    const waiters = {
      record: { entity: doc.entityKind, id: doc.entityId },
      pass: {
        name: "vectorize.sync",
        key: `${doc.entityId}:${doc.sourceHash}`,
      },
    };
    const retained = await retainedVectorArtifact(db, doc, hash);
    const repairSelected =
      retained?.artifactState === embeddingArtifactState.enum.selected;
    if (retained?.submissionId && !repairSelected) {
      const id = await queueAsk(db, embeddingAsk, input, waiters);
      const [remote] = await port.vectorStore.getByIds([retained.id]);
      if (
        remote &&
        retained.vectorHash &&
        (await vectorPayloadHash(remote.values)) === retained.vectorHash
      ) {
        const claimed = await claimExternalAsk(
          db,
          { ...embeddingAsk, produce: undefined },
          { id, executor: "vectorize.lookup", leaseMs: 60000 },
        );
        const owned = claimed ?? (await vectorLookupClaim(db, id));
        if (owned?.token && owned.executor) {
          const { productionKernel } = await import("~/server/kernel/kernel");
          await settleExternalAsk(
            db,
            (await productionKernel()).registry,
            embeddingAsk,
            { id: owned.id, token: owned.token, executor: owned.executor },
            { output: remote.values, model: config.model },
            {
              validate: (tx) => lockVectorDocument(tx, doc),
              evidence: async () => [],
            },
          );
        }
      }
    }
    const values = await withAsk(
      db,
      {
        ...embeddingAsk,
        produce: async () => {
          const [output] = await port.embed([doc.semanticText], {
            db,
            feature: "entity_embedding",
            config,
          });
          if (!output) throw new Error("Embedding provider returned no vector");
          return { output, model: config.model };
        },
      },
      input,
      waiters,
    );
    const artifact = await claim.fenced((tx) =>
      stageVectorArtifact(tx, doc, hash, config),
    );
    if (artifact === "prior_upload")
      throw new WorkDeferredError(
        "Waiting for the prior search vector upload claim to finish",
        new Date(Date.now() + 30_000),
        "provider_capacity",
      );
    if (
      artifact &&
      (artifact.artifactState !== embeddingArtifactState.enum.selected ||
        repairSelected)
    ) {
      if (!artifact.submissionId || repairSelected) {
        const receipts = await port.vectorStore.upsert([
          { id: artifact.id, entityKind: doc.entityKind, values },
        ]);
        const receipt = receipts.get(artifact.id);
        if (!receipt) throw new Error("Vectorize returned no upload receipt");
        const vectorHash = await vectorPayloadHash(values);
        await claim.fenced((tx) =>
          recordVectorUpload(tx, artifact.id, receipt, vectorHash),
        );
      }
      const [observed] = await port.vectorStore.getByIds([artifact.id]);
      if (
        !observed ||
        (await vectorPayloadHash(observed.values)) !==
          (await vectorPayloadHash(values))
      ) {
        const visibilityChecks = (cursor.visibilityChecks ?? 0) + 1;
        if (visibilityChecks > 12)
          throw new Error(
            "Vectorize upload did not become visible after 12 checks",
          );
        return {
          cursor: { ...cursor, visibilityChecks },
          done: false,
          availableAt: new Date(Date.now() + 5000),
        };
      }
      await claim.fenced((tx) => selectVisibleVector(tx, doc, artifact.id));
    }
  }
  const retired = await retiredVectorIds(db);
  if (retired.length) {
    const receipts = await port.vectorStore.deleteByIds(retired);
    await claim.fenced((tx) =>
      recordEmbeddingDeletions(
        tx,
        [...receipts].map(([id, receipt]) => ({ id, receipt })),
      ),
    );
  }
  return { cursor: raw, done: retired.length < 100 };
}
