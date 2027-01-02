import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
} from "@cubby/schemas/image";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { putPresignedObject } from "~/lib/presigned-upload";
import { showErrorToast } from "~/ui/primitives/error-details";

export interface UploadedImage {
  id: string;
  url: string;
  filename: string;
}

type ImageUploadResult =
  | { state: "complete"; image: UploadedImage }
  | { state: "failed"; uploadedImage?: UploadedImage }
  | { state: "in-flight" };

type AllowedImageContentType = (typeof ALLOWED_IMAGE_TYPES)[number];

const IMAGE_TYPE_LABELS: Record<AllowedImageContentType, string> = {
  "image/jpeg": "JPEG",
  "image/png": "PNG",
  "image/gif": "GIF",
  "image/webp": "WebP",
  "image/avif": "AVIF",
  "image/heic": "HEIC",
  "image/heif": "HEIF",
};

const ALLOWED_IMAGE_TYPE_LABELS = ALLOWED_IMAGE_TYPES.map(
  (type) => IMAGE_TYPE_LABELS[type],
);

export const ALLOWED_IMAGE_TYPES_DESCRIPTION =
  ALLOWED_IMAGE_TYPE_LABELS.length > 1
    ? `${ALLOWED_IMAGE_TYPE_LABELS.slice(0, -1).join(", ")}, or ${ALLOWED_IMAGE_TYPE_LABELS.at(-1)}`
    : (ALLOWED_IMAGE_TYPE_LABELS[0] ?? "");

export function validateImageUploadFile(
  file: File,
  options: { emptyTypeLabel?: string } = {},
):
  | { ok: true; contentType: AllowedImageContentType }
  | { ok: false; message: string } {
  const contentType = ALLOWED_IMAGE_TYPES.find((type) => type === file.type);
  if (!contentType) {
    const label = file.type || options.emptyTypeLabel || "";
    return {
      ok: false,
      message: `Unsupported image type: ${label}. Allowed: ${ALLOWED_IMAGE_TYPE_LABELS.join(", ")}.`,
    };
  }
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return {
      ok: false,
      message: `${file.name} exceeds the upload size limit.`,
    };
  }
  return { ok: true, contentType };
}

type ImageUploadOperations = Pick<
  typeof imageUpload,
  "uploadImage" | "markUploaded"
>;

/**
 * Standalone `/images` upload transport: validate → presigned PUT → finalize.
 *
 * Unlike `PendingImageUpload`, no owning form will later associate this row,
 * so a successful PUT must be finalized here instead of being left PENDING.
 * A completed PUT is checkpointed in the caller's draft before `markUploaded`.
 * If that final step fails, retry only finalizes the same image row: it never
 * creates another pending row or uploads the bytes again.
 */
export function useImageUpload(
  operations: ImageUploadOperations = imageUpload,
) {
  const [activeUploadCount, setActiveUploadCount] = useState(0);
  const inFlightFilesRef = useRef(new WeakSet<File>());

  const uploadImageMutation = useMutation(
    operations.uploadImage.mutationOptions({
      // No toast here: `uploadFile`'s catch below already turns any failure
      // in this flow into one `showErrorToast`; a populated `onError` would
      // additionally trigger the global toast.
      onError: () => {},
    }),
  );
  const markUploadedMutation = useMutation(
    operations.markUploaded.mutationOptions({
      onError: () => {},
    }),
  );

  const uploadFile = useCallback(
    async (
      file: File,
      checkpoint?: UploadedImage,
    ): Promise<ImageUploadResult> => {
      if (inFlightFilesRef.current.has(file)) return { state: "in-flight" };

      let validatedContentType: AllowedImageContentType | undefined;
      if (!checkpoint) {
        const validation = validateImageUploadFile(file);
        if (!validation.ok) {
          toast.error(validation.message);
          return { state: "failed" };
        }
        validatedContentType = validation.contentType;
      }

      inFlightFilesRef.current.add(file);
      setActiveUploadCount((count) => count + 1);
      let uploadedImage = checkpoint;
      try {
        if (!uploadedImage) {
          const initResult = await uploadImageMutation.mutateAsync({
            filename: file.name,
            contentType: validatedContentType!,
            size: file.size,
          });

          await putPresignedObject(
            initResult.uploadUrl,
            file,
            validatedContentType!,
          );

          uploadedImage = {
            id: initResult.imageId,
            url: initResult.url,
            filename: file.name,
          };
        }

        await markUploadedMutation.mutateAsync({ id: uploadedImage.id });
        return { state: "complete", image: uploadedImage };
      } catch (error) {
        showErrorToast(error, `Upload failed for ${file.name}`);
        return { state: "failed", uploadedImage };
      } finally {
        inFlightFilesRef.current.delete(file);
        setActiveUploadCount((count) => Math.max(0, count - 1));
      }
    },
    [markUploadedMutation, uploadImageMutation],
  );

  return {
    uploadFile,
    isUploading: activeUploadCount > 0,
  };
}
