import type { ActorContext } from "@cubby/schemas/context";
import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import {
  attachableImageEntity,
  projectImageSummarySchema,
  type createFileUploadInput,
  type getImageByIdSchema,
  type imageAttachExistingInput,
  type importImageFromUrlSchema,
  type mcpAttachFileInput,
} from "@cubby/schemas/image";
import { type AppErrorReason } from "@cubby/schemas/values/error-utils";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { z } from "zod";

import { imageUploadContract } from "~/domains/image/image-upload.contract";
import { imageContract } from "~/domains/image/image.contract";
import {
  attachExistingImageToEntity,
  readImageById,
  getImageHashIndex,
  getImagesByProjectIds,
  setImagePerceptualHashes,
  cullPendingImageStorage,
} from "~/domains/image/server/repo/image";
import { recordImageSightings } from "~/domains/image/server/repo/image-sighting";
import {
  attachFileToEntity,
  createFileUpload,
  importImageFromUrl,
  initiateDocumentUpload,
  initiateImageUploadWithoutEntity,
} from "~/domains/image/server/repo/image-storage";
import { withStagedUploads } from "~/domains/image/server/repo/staged-upload-promotion";
import { readDocumentText } from "~/domains/image/server/service/document-text";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { AppError, createAppError } from "~/server/errors/app-error";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { readPublicEntityRow } from "~/server/generic/derived/service/public-read";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  readImageAnalysis,
  recordImageAnalysis,
} from "./image-analysis.server";

/**
 * Finalize a standalone upload once the client's presigned PUT succeeded.
 * The staged bytes are inspected and bound to a server-owned key exactly as
 * an entity write binds `pendingImageIds`: the row keeps its `IMG-` code but
 * stops pointing at the key its presigned PUT can still rewrite, and turns
 * UPLOADED with the verified hash, dimensions and render status processing
 * reads. Missing or unrenderable bytes leave the row PENDING for a retry.
 */
export async function markImageUploadedWorkflow(
  db: Database,
  input: z.output<typeof getImageByIdSchema>,
) {
  const imageId = await resolveOrThrow(db, "image", input.id);
  const current = await readImageById(db, imageId);
  // A retried call, or an upload an entity write already verified and adopted.
  if (current.status === "UPLOADED") return current;
  await withStagedUploads(db, [input.id], { folder: "uploads" }, (adopt) =>
    withTransactionDatabase(db, adopt),
  );
  return readImageById(db, imageId);
}

/** Storage failures surface as one declared reason; `preserveAppError` keeps a
 * more specific reason the storage layer already chose. */
async function translateImageFailure<Output>(
  run: () => Promise<Output>,
  reason: AppErrorReason,
  message: string,
  preserveAppError = false,
): Promise<Output> {
  try {
    return await run();
  } catch (error) {
    if (preserveAppError && error instanceof AppError) throw error;
    throw createAppError(reason, message, error);
  }
}

const uploadReceipt = (result: {
  uploadUrl: string;
  imageId: string;
  key: string;
  url: string;
}) => ({
  uploadUrl: result.uploadUrl,
  imageId: result.imageId,
  key: result.key,
  url: result.url,
});

export const attachFileWorkflow = (
  db: Database,
  input: z.output<typeof mcpAttachFileInput>,
  actor?: ActorContext,
) =>
  translateImageFailure(
    () => attachFileToEntity(db, input, actor),
    "IMAGE_UPLOAD_FAILED",
    "Failed to attach file",
    true,
  );

export const createFileUploadWorkflow = (
  db: Database,
  input: z.output<typeof createFileUploadInput>,
) =>
  translateImageFailure(
    () => createFileUpload(db, input),
    "IMAGE_UPLOAD_FAILED",
    "Failed to create file upload",
    true,
  );

export const attachExistingImageWorkflow = async (
  db: Database,
  actor: ActorContext,
  input: z.output<typeof imageAttachExistingInput>,
) => {
  const attach = await attachExistingImageToEntity(db, input, actor);
  return {
    imageId: input.imageId,
    targetId: input.targetId,
    reused: attach.reused,
  };
};

async function importImageFromUrlOperation(
  db: Database,
  input: z.output<typeof importImageFromUrlSchema>,
) {
  return translateImageFailure(
    async () => {
      const request = {
        sourceUrl: input.url,
        filenamePrefix: `${input.entityKind ?? "image"}-url-import`,
      };
      const result = await importImageFromUrl(db, request);
      if (!result) throw new Error("Failed to fetch image from URL");
      const filename =
        new URL(request.sourceUrl).pathname.split("/").pop() ||
        `${request.filenamePrefix}.jpg`;
      return {
        imageId: result.imageId,
        key: result.key,
        url: result.url,
        filename,
      };
    },
    "IMAGE_IMPORT_FAILED",
    "Failed to import image from URL",
  );
}

async function getImage(
  context: EntityKernelContext,
  id: string,
  missing: "error" | "null",
) {
  const result = await executeEntityAs(context, "get", {
    entity: "image",
    id,
    missing,
  });
  return result.item;
}

/**
 * Keep the shortcode-facing projection aligned with the paired resolver result.
 * A zip is only valid when resolution preserves input cardinality.
 */
export function projectImageSummaries<TImage>(
  projectIds: readonly ProjectShortcode[],
  entityIds: readonly string[],
  imagesByEntityId: Readonly<Record<string, readonly TImage[]>>,
) {
  if (entityIds.length !== projectIds.length) {
    throw new Error("Project resolution changed result cardinality");
  }
  const shortcodeByEntityId = new Map<string, ProjectShortcode>(
    entityIds.map((entityId, index): [string, ProjectShortcode] => {
      const shortcode = projectIds[index];
      if (!shortcode) {
        throw new Error("Project resolution changed result cardinality");
      }
      return [entityId, shortcode];
    }),
  );
  const entries: [ProjectShortcode, TImage[]][] = [];
  for (const [entityId, images] of Object.entries(imagesByEntityId)) {
    const shortcode = shortcodeByEntityId.get(entityId);
    if (shortcode) entries.push([shortcode, [...images]]);
  }
  return Object.fromEntries(entries);
}

export const imageHandlers = implementOperationDomain(imageContract, {
  recordSightings: (context, input) =>
    recordImageSightings(context.db, input.items, context.actorContext),
  readDocumentText: (context, input) => readDocumentText(context.db, input.id),
  analysis: (context, input) => readImageAnalysis(context, input.id),
  recordAnalysis: (context, input) =>
    recordImageAnalysis(context, input.id, input.analysis),
  update: async (context, input) => {
    // Update the stored row, then reload the enriched projection consumers render.
    await executeEntityAs(context, "update", {
      entity: "image",
      id: input.id,
      data: input.data,
    });
    const refreshed = await getImage(context, input.id, "error");
    if (refreshed === null)
      throw new Error("Updated image could not be reloaded");
    return refreshed;
  },
  attachExisting: (context, input) => {
    const parsed = parseShortcode(input.targetId);
    if (!attachableImageEntity.safeParse(parsed?.type).success)
      throw new Error(
        `${input.targetId} is not an image attachment target; expected ${attachableImageEntity.options.join(", ")}.`,
      );
    return attachExistingImageWorkflow(context.db, context.actorContext, input);
  },
  delete: async (context, input) => {
    const result = await executeEntityAs(context, "delete", {
      entity: "image",
      ids: input.ids,
    });
    return {
      deleted: result.deletedReferences.length,
      sideEffects: result.sideEffects,
    };
  },
  projectSummaries: async (context, input) => {
    const entityIds = await resolveAllOrThrow(
      context.db,
      "project",
      input.projectIds,
    );
    const imagesByEntityId = await getImagesByProjectIds(context.db, entityIds);
    const rows = Object.values(imagesByEntityId).flat();
    const publicRows = await publicFieldEnvelopeRows({
      db: context.db,
      entity: "image",
      schema: projectImageSummarySchema,
      rows,
    });
    let offset = 0;
    const publicImagesByEntityId = Object.fromEntries(
      Object.entries(imagesByEntityId).map(([entityId, images]) => {
        const group = publicRows.slice(offset, offset + images.length);
        offset += images.length;
        return [entityId, group];
      }),
    );
    return projectImageSummaries(
      input.projectIds,
      entityIds,
      publicImagesByEntityId,
    );
  },
  hashIndex: (context) => getImageHashIndex(context.db),
  setPerceptualHashes: (context, input) =>
    setImagePerceptualHashes(context.db, input),
});

export const imageUploadHandlers = implementOperationDomain(
  imageUploadContract,
  {
    markUploaded: async (context, input) =>
      readPublicEntityRow({
        db: context.db,
        entity: "image",
        projection: "detail",
        row: await markImageUploadedWorkflow(context.db, input),
      }),
    uploadImage: async (context, input) =>
      translateImageFailure(
        async () =>
          uploadReceipt(
            await initiateImageUploadWithoutEntity(context.db, {
              ...input,
              wardrobeUploadUserId:
                input.entityKind === "INVENTORYSET"
                  ? context.actorContext.userId
                  : undefined,
            }),
          ),
        "IMAGE_UPLOAD_FAILED",
        "Failed to initiate upload",
      ),
    uploadDocument: async (context, input) =>
      translateImageFailure(
        async () =>
          uploadReceipt(await initiateDocumentUpload(context.db, input)),
        "IMAGE_UPLOAD_FAILED",
        "Failed to initiate upload",
      ),
    importFromUrl: (context, input) =>
      importImageFromUrlOperation(context.db, input),
    cullPendingImages: (context, input) =>
      translateImageFailure(
        () => cullPendingImageStorage(context.db, input.olderThanHours),
        "IMAGE_CULL_FAILED",
        "Failed to cull pending images",
      ),
    createFileUpload: (context, input) =>
      createFileUploadWorkflow(context.db, input),
    attachFile: (context, input) => {
      const parsed = parseShortcode(input.entityId);
      const attachable = attachableImageEntity.safeParse(parsed?.type);
      if (!attachable.success)
        throw new Error(
          `${input.entityId} names a ${parsed?.type ?? "unknown"}; files attach to a ${attachableImageEntity.options.join(", ")}.`,
        );
      return attachFileWorkflow(
        context.db,
        {
          ...input,
          entityKind: attachable.data,
        },
        context.actorContext,
      );
    },
  },
);
