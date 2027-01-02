import type { RawPhotoProductOwnPhoto } from "@cubby/schemas/photo-import-raw-read";
import {
  PHOTO_RUN_VIEW_EDGE_PX,
  photoCandidateGroupResult,
  photoGroupingBoundary,
  photoRunCandidatesResponse,
  photoProductEvidence,
  photoProductCandidate,
  photoProductOwnPhoto,
} from "@cubby/schemas/photo-import-run";
import type { photoRunContextImage } from "@cubby/schemas/photo-import-run";
import type { z } from "zod";

import { extractImageMetadata } from "~/domains/image/server/service/image-metadata";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import {
  linkablePhotoGroupExpenses,
  photoRunCandidates,
  rejectPhotoProductCandidate,
} from "~/domains/photo-import/server/repo/photo-group-candidates";
import { commitPhotoImport } from "~/domains/photo-import/server/repo/photo-import-commit";
import {
  findPhotoProductCandidates,
  loadPhotoProductEvidence,
} from "~/domains/photo-import/server/repo/photo-product-candidates";
import {
  admitPhotoRunBatch,
  advancePhotoRunQuietly,
  startPhotoGroupingForActor,
  excludeFailedPhotoRunImages,
  readPhotoRunSnapshot,
  requirePhotoUploadMember,
  sealPhotoRunBatch,
  setPhotoRunProcessor,
} from "~/domains/photo-import/server/repo/run/lifecycle";
import {
  finalizePhotoRun,
  finalizePhotoRunUpload,
  stagePhotoRunUpload,
  startPhotoInventoryRun,
} from "~/domains/photo-import/server/repo/run/photo-run";
import {
  listPhotoRunContextPage,
  readRemainingPhotoRunContextPage,
  setPhotoRunDefaults,
  resolvePhotoGroupConcern,
  approvePhotoGroupProposals,
  assertPhotoRunReviewer,
  chooseExistingProductForPhotoGroup,
  discardPhotoGroupProposal,
  listPhotoGroupProposals,
  PhotoGroupSaveConflictError,
  readPhotoRunReview,
  proposePhotoGroups,
  updatePhotoGroupProductDraft,
} from "~/domains/photo-import/server/repo/run/proposals";
import {
  endPhotoRunLiveActivity,
  endPhotoRunNotification,
  registerPhotoRunLiveActivity,
  registerPhotoRunNotification,
} from "~/domains/photo-import/server/repo/run/run-push";
import { recordOfferedPhotoPage } from "~/domains/photo-import/server/repo/run/run-state";
import { commitPhotoGroup } from "~/domains/photo-import/server/repo/run/writer";
import { reconcilePhotoImport } from "~/domains/photo-import/server/service/photo-import-reconcile.service";
import { manifestPhotoImportRouteAdapter } from "~/domains/photo-import/server/service/photo-import-route.adapter";
import { stagePhotoImport } from "~/domains/photo-import/server/service/photo-import-stage.service";
import { analysisImageUrl } from "~/lib/image-url";
import { decideProductVariantComparisons } from "~/server/ai/semantic-decisions";
import type { Database } from "~/server/db";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { findVisualProductMatchesForShortcodes } from "~/server/generic/embedding/service/photo-embedding-sync";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

function sliceByCounts<T>(
  flat: readonly T[],
  counts: readonly number[],
): T[][] {
  let offset = 0;
  return counts.map((count) => {
    const group = flat.slice(offset, offset + count);
    offset += count;
    return group;
  });
}

/** Serialize every selected own-photo Image once per operation response. */
async function publicOwnPhotos<
  T extends { ownPhotos?: readonly RawPhotoProductOwnPhoto[] },
>(db: Database, rows: readonly T[]) {
  const photos = await publicFieldEnvelopeRows({
    db,
    entity: "image",
    schema: photoProductOwnPhoto,
    rows: rows.flatMap((row) => row.ownPhotos ?? []),
  });
  const groups = sliceByCounts(
    photos,
    rows.map((row) => row.ownPhotos?.length ?? 0),
  );
  return rows.map(({ ownPhotos, ...row }, index) => ({
    ...row,
    ownPhotos: ownPhotos === undefined ? undefined : groups[index]!,
  }));
}

export const photoImportHandlers = implementOperationDomain(
  photoImportContract,
  {
    startGrouping: async (context, input) => {
      return startPhotoGroupingForActor(
        context.db,
        context.actorContext,
        context.auth.userId,
        input.runId,
      );
    },
    review: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const snapshot = await readPhotoRunSnapshot(context.db, input.runId);
      return {
        review: snapshot.review,
        defaults: snapshot.defaults,
        images: snapshot.images,
        lifecycle: snapshot.lifecycle,
      };
    },
    candidates: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const { review, images } = await readPhotoRunReview(
        context.db,
        input.runId,
      );
      const proposal = review.proposals.find(
        (item) => item.groupKey === input.groupKey,
      );
      if (!proposal) throw new Error("Photo group was not found");
      const result = await photoRunCandidates(
        context.db,
        { ...review, proposals: [proposal] },
        images,
        {
          ...context.actorContext,
          runId: await resolveOrThrow(context.db, "run", input.runId),
        },
        decideProductVariantComparisons,
        undefined,
        (imageShortcodes) =>
          findVisualProductMatchesForShortcodes(context.db, imageShortcodes),
      );
      const group = result.groups[0];
      if (!group) throw new Error("Photo candidate group was not found");
      return photoCandidateGroupResult.parse({
        ...group,
        candidates: await publicOwnPhotos(context.db, group.candidates),
      });
    },
    candidatesBatch: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const { review, images } = await readPhotoRunReview(
        context.db,
        input.runId,
      );
      const result = await photoRunCandidates(
        context.db,
        review,
        images,
        {
          ...context.actorContext,
          runId: await resolveOrThrow(context.db, "run", input.runId),
        },
        decideProductVariantComparisons,
        input.groupKeys,
        (imageShortcodes) =>
          findVisualProductMatchesForShortcodes(context.db, imageShortcodes),
      );
      const candidates = await publicOwnPhotos(
        context.db,
        result.groups.flatMap((group) => group.candidates),
      );
      const grouped = sliceByCounts(
        candidates,
        result.groups.map((group) => group.candidates.length),
      );
      return photoRunCandidatesResponse.parse({
        groups: result.groups.map((group, index) => ({
          ...group,
          candidates: grouped[index]!,
        })),
      });
    },
    productEvidence: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const id = await resolveOrThrow(context.db, "product", input.productId);
      const evidence = (
        await loadPhotoProductEvidence(context.db, [id], context.actorContext)
      ).get(id);
      if (!evidence) throw new Error("Product was not found");
      const [result] = await publicOwnPhotos(context.db, [evidence]);
      return photoProductEvidence.parse(result);
    },
    rejectCandidate: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return rejectPhotoProductCandidate(context.db, input, context);
    },
    linkableExpenses: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return linkablePhotoGroupExpenses(
        context.db,
        input,
        context.actorContext,
      );
    },
    chooseExisting: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const saved = await chooseExistingProductForPhotoGroup(
        context.db,
        buildCrudServices,
        input,
        context.actorContext,
      );
      return { ...saved, results: [] };
    },
    resolveConcern: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return {
        ...(await resolvePhotoGroupConcern(
          context.db,
          input,
          context.actorContext,
        )),
        results: [],
        frozenGroupKeys: [],
      };
    },
    updateDraft: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const saved = await updatePhotoGroupProductDraft(
        context.db,
        buildCrudServices,
        input,
        context.actorContext,
      );
      return { ...saved, results: [] };
    },
    approveGroups: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const approved = await approvePhotoGroupProposals(
        context.db,
        buildCrudServices,
        {
          runId: input.runId,
          groupKeys: input.groupKeys,
          expectedRevisions: input.expectedRevisions,
        },
        context.actorContext,
      );
      return { ...approved, frozenGroupKeys: [] };
    },
    discardGroup: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      const discarded = await discardPhotoGroupProposal(
        context.db,
        buildCrudServices,
        input,
        context.actorContext,
      );
      return { ...discarded, results: [], frozenGroupKeys: [] };
    },
    saveGroups: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      try {
        const saved = await proposePhotoGroups(
          context.db,
          buildCrudServices,
          input,
          "member",
          undefined,
          context.actorContext,
          input.expectedRevisions,
          input.extraViewMerges,
        );
        return { ...saved, results: [] };
      } catch (error) {
        if (!(error instanceof PhotoGroupSaveConflictError)) throw error;
        const review = await listPhotoGroupProposals(context.db, input.runId);
        return {
          ...review,
          results: [],
          frozenGroupKeys: [],
          saveConflicts: error.conflicts,
        };
      }
    },
    stage: (context, input) => stagePhotoImport(context.db, input),
    commit: (context, input) =>
      commitPhotoImport(context, input, manifestPhotoImportRouteAdapter),
    setDefaults: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      await setPhotoRunDefaults(context.db, input.runId, input.defaults);
      const { review, images, lifecycle, defaults } =
        await readPhotoRunSnapshot(context.db, input.runId);
      return { review, images, lifecycle, defaults };
    },
    createRun: async (context, input) => {
      const memberUpload = context.actorContext.channel === "mcp";
      if (memberUpload)
        await requirePhotoUploadMember(context.db, context.actorContext);
      if (input.defaults?.locationId)
        await resolveOrThrow(context.db, "location", input.defaults.locationId);
      const ledgerPartyId = input.ledgerPartyId
        ? await resolveOrThrow(context.db, "ledgerParty", input.ledgerPartyId)
        : undefined;
      const run = await startPhotoInventoryRun(context.db, {
        ledgerPartyId,
        actorUserId: context.auth.userId,
        notes: input.notes,
        defaults: input.defaults,
        grouping: {
          processor: input.processor,
          clientBatchId: input.clientBatchId,
          imageCount: input.imageCount,
        },
        deviceId: memberUpload ? null : context.actorContext.deviceInstallId,
        memberUpload,
      });
      return { runId: run.publicId };
    },
    admitBatch: async (context, input) => {
      if (context.actorContext.channel === "mcp")
        return admitPhotoRunBatch(context.db, input, context.actorContext);
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return admitPhotoRunBatch(context.db, input);
    },
    sealBatch: async (context, input) => {
      if (context.actorContext.channel === "mcp")
        return sealPhotoRunBatch(context.db, input, context.actorContext);
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return sealPhotoRunBatch(context.db, input);
    },
    setProcessor: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return setPhotoRunProcessor(context.db, input);
    },
    excludeFailed: async (context, input) => {
      await assertPhotoRunReviewer(
        context.db,
        context.actorContext,
        input.runId,
      );
      return excludeFailedPhotoRunImages(context.db, input);
    },
    registerLiveActivity: (context, input) =>
      registerPhotoRunLiveActivity(context.db, context.actorContext, input),
    endLiveActivity: (context, input) =>
      endPhotoRunLiveActivity(context.db, context.actorContext, input),
    registerNotification: (context, input) =>
      registerPhotoRunNotification(context.db, context.actorContext, input),
    endNotification: (context, input) =>
      endPhotoRunNotification(context.db, context.actorContext, input),
    finalize: (context, input) =>
      finalizePhotoRun(context.db, input, context.actorContext),
    stageUpload: (context, input) =>
      stagePhotoRunUpload(context.db, input, context.actorContext),
    finalizeUpload: (context, input) =>
      finalizePhotoRunUpload(
        context.db,
        input,
        context.actorContext,
        (bytes, contentType) => {
          const capture = extractImageMetadata(bytes, contentType);
          return (
            capture && {
              ...capture,
              capturedAt: capture.capturedAt?.toISOString() ?? null,
            }
          );
        },
      ),
    reconcile: (context, input) => reconcilePhotoImport(context.db, input),
    runContext: async (context, input) => {
      const cursor = input.cursor ?? 0;
      const limit =
        input.limit ??
        (input.remaining
          ? PHOTO_REMAINING_PAGE_DEFAULT
          : PHOTO_CONTEXT_PAGE_DEFAULT);
      const withImageUrls = input.withImageUrls === true;
      const source = input.remaining
        ? await readRemainingPhotoRunContextPage(context.db, input.runId, {
            cursor,
            limit,
            withImageUrls,
          })
        : await listPhotoRunContextPage(context.db, input.runId, {
            cursor,
            limit,
            withImageUrls,
          });
      const rawBoundary =
        "boundaryGroup" in source ? source.boundaryGroup : null;
      const boundaryGroup = rawBoundary
        ? photoGroupingBoundary.parse(rawBoundary)
        : null;
      const boundaryTooLarge =
        boundaryGroup !== null &&
        utf8JsonBytes(boundaryGroup) > PHOTO_BOUNDARY_BYTES;
      const summaries = source.images.map((image) => {
        const summary: z.infer<typeof photoRunContextImage> = {
          id: image.id,
          position: image.position,
          capturedAt: image.capturedAt,
          capturedAtOffsetMinutes: image.capturedAtOffsetMinutes,
          targetState: image.targetState,
          describe: image.describe,
          description: clip(image.description, DESCRIPTION_CHARS),
          recognizedText: clip(image.recognizedText, RECOGNIZED_TEXT_CHARS),
        };
        if (withImageUrls && image.originalUrl) {
          summary.viewUrl = analysisImageUrl(
            image.originalUrl,
            PHOTO_RUN_VIEW_EDGE_PX,
          );
          summary.originalUrl = image.originalUrl;
          summary.cutoutUrl = image.cutoutUrl;
        }
        return summary;
      });
      const end = cursor + summaries.length;
      const page = {
        runId: input.runId,
        ledgerPartyId: source.ledgerPartyId,
        notes: source.notes,
        defaults: source.defaults,
        totalImages: source.totalImages,
        remaining: input.remaining === true,
        boundaryGroup: boundaryTooLarge ? null : boundaryGroup,
        boundaryReviewRequired:
          boundaryTooLarge && boundaryGroup
            ? `Group ${boundaryGroup.groupKey} has more evidence than one model page can carry. Keep this saved group for member review and continue only with uncovered photos.`
            : null,
        nextCursor: end < source.totalAvailable ? end : null,
        images: summaries,
      };
      if (!input.remaining) return page;
      // Advance only past returned photos. JSON overhead and UTF-8 OCR count
      // against the same budget, so a page is complete evidence, never truncated JSON.
      if (summaries.length > 0) {
        const shellBytes = utf8JsonBytes({
          ...page,
          nextCursor: cursor + summaries.length,
          images: [],
        });
        let usedBytes = shellBytes;
        const kept: z.infer<typeof photoRunContextImage>[] = [];
        for (const summary of summaries) {
          const itemBytes = utf8JsonBytes(summary) + (kept.length > 0 ? 1 : 0);
          if (
            kept.length > 0 &&
            usedBytes + itemBytes > PHOTO_CONTEXT_PAGE_BYTES
          )
            break;
          kept.push(summary);
          usedBytes += itemBytes;
        }
        if (kept.length < summaries.length) {
          page.images = kept;
          page.nextCursor = cursor + kept.length;
        }
      }
      if (utf8JsonBytes(page) > PHOTO_CONTEXT_PAGE_BYTES)
        throw new Error(
          "Photo Run notes or one photo exceed the bounded context budget; preserve the evidence and review this Run manually",
        );
      if (
        context.actorContext.agentId?.startsWith("pi:") &&
        context.actorContext.runId &&
        context.actorContext.generation &&
        cursor === 0
      ) {
        await recordOfferedPhotoPage(
          context.db,
          context.actorContext.runId,
          context.actorContext.generation,
          page,
        );
      }
      return page;
    },
    productCandidates: async (context, input) => {
      const visual = input.imageIds?.length
        ? await findVisualProductMatchesForShortcodes(
            context.db,
            input.imageIds,
          )
        : undefined;
      return {
        candidates: (
          await publicOwnPhotos(
            context.db,
            await findPhotoProductCandidates(
              context.db,
              { ...input, visualMatches: visual?.matches },
              context.actorContext,
              decideProductVariantComparisons,
            ),
          )
        ).map((row) => photoProductCandidate.parse(row)),
        // A failed visual lookup is a diagnostic, not evidence of no match.
        ...(visual?.unavailable
          ? { visualUnavailable: visual.unavailable }
          : {}),
      };
    },
    proposals: (context, input) =>
      listPhotoGroupProposals(context.db, input.runId, input),
    // A run-bound coordinator's envelope carries its signed dispatch
    // generation (`tool-registration` drops any unsigned value); any other
    // MCP caller is an external Claude/Codex session.
    proposeGroups: async (context, input) => {
      const proposed = await proposePhotoGroups(
        context.db,
        buildCrudServices,
        input,
        context.actorContext.agentId?.startsWith("pi:")
          ? "coordinator"
          : context.actorContext.agentId
            ? "external_agent"
            : "member",
        input._runExecution?.generation,
        context.actorContext,
      );
      // A handoff moves the Run's lifecycle, so its Live Activity follows.
      if (input.takeOverPausedRun)
        await advancePhotoRunQuietly(
          context.db,
          await resolveOrThrow(context.db, "run", input.runId),
        );
      return proposed;
    },
    commitGroup: (context, input) =>
      commitPhotoGroup(
        context.db,
        buildCrudServices,
        input,
        context.actorContext,
      ),
  },
);

// A photo's text is bounded for the same reason the page is (see
// `PHOTO_CONTEXT_PAGE_MAX`): only the current page stays in model context.
const PHOTO_CONTEXT_PAGE_DEFAULT = 50;
const PHOTO_REMAINING_PAGE_DEFAULT = 20;
const PHOTO_CONTEXT_PAGE_BYTES = 32_000;
const PHOTO_BOUNDARY_BYTES = 16_000;
const DESCRIPTION_CHARS = 800;
const RECOGNIZED_TEXT_CHARS = 400;

const clip = (text: string | null, max: number) =>
  text && text.length > max ? `${text.slice(0, max)}…` : text;

const utf8JsonBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");
