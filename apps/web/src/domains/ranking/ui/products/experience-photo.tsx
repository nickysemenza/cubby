import type { ImageShortcode } from "@cubby/schemas/identifiers";
import { imageShortcode } from "@cubby/schemas/identifiers";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
} from "@cubby/schemas/image";
import { cn } from "cn";
import { type ReactNode, useRef, useState } from "react";

import {
  type UploadedImage,
  useImageUpload,
  validateImageUploadFile,
} from "~/domains/image/ui/use-image-upload";
import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import { Image } from "~/ui/domain/image";
import { MediaCover } from "~/ui/domain/media-cover";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { ImageIcon } from "~/ui/icons/image.gen";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** The photo at reading size; opens the shared viewer. */
function LeadPhoto({ url, title }: { url: string; title: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={`View photo of ${title}`}
        onClick={() => setOpen(true)}
        className="relative block aspect-[3/4] w-full cursor-zoom-in overflow-hidden rounded-well bg-well outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Image
          src={url}
          alt=""
          displayWidth={360}
          fit="cover"
          fallback={
            <span className="flex size-full items-center justify-center">
              <ImageIcon
                aria-hidden
                className="size-6 text-muted-foreground/60"
              />
            </span>
          }
          className="absolute inset-0 size-full"
        />
      </button>
      <PhotoViewer
        images={[{ id: url, filename: title, url }]}
        imageUrl={(entry) => entry.url}
        index={open ? 0 : null}
        onOpenChange={setOpen}
        onIndexChange={() => undefined}
      />
    </>
  );
}

/**
 * A photo beside its heading, with the rest below on a phone and under the
 * heading on desktop. Without a photo the text takes the full width.
 */
export function PhotoLayout({
  url,
  title,
  heading,
  children,
}: {
  url: string | null;
  title: string;
  heading: ReactNode;
  children: ReactNode;
}) {
  // One tree either way: a photo arriving mid-edit must not remount the note.
  return (
    <div
      className={cn(
        "grid gap-4",
        url
          ? "grid-cols-[minmax(6.5rem,8.5rem)_minmax(0,1fr)] md:grid-cols-[minmax(12rem,17rem)_minmax(0,1fr)] md:grid-rows-[auto_1fr] md:gap-x-6"
          : "grid-cols-1",
      )}
    >
      {url ? (
        <div className="md:row-span-2">
          <LeadPhoto url={url} title={title} />
        </div>
      ) : null}
      {heading}
      <div
        className={cn(
          "min-w-0",
          url && "col-span-2 md:col-span-1 md:col-start-2",
        )}
      >
        {children}
      </div>
    </div>
  );
}

export interface ExperiencePhoto {
  id: ImageShortcode;
  url: string;
}

/**
 * One photo for an experience. The owner holds this, so it can wait for the
 * upload before saving; a retry finishes a stored upload instead of sending
 * the bytes again.
 */
interface ExperiencePhotoController {
  value: ExperiencePhoto | null;
  isUploading: boolean;
  failed: boolean;
  failureMessage?: string | null;
  upload: (file: File) => void;
  retry: () => void;
  clear: () => void;
}

export function useExperiencePhoto(
  initial: ExperiencePhoto | null,
  {
    onUploaded,
    onDiscarded,
  }: {
    onUploaded?: (photo: ExperiencePhoto) => void;
    /** The photo on screen was removed or is being replaced. */
    onDiscarded?: () => void;
  } = {},
): ExperiencePhotoController {
  const { uploadFile, isUploading } = useImageUpload();
  const [value, setValue] = useState<ExperiencePhoto | null>(initial);
  const [failed, setFailed] = useState<{
    file: File;
    checkpoint?: UploadedImage;
    message: string;
  } | null>(null);
  // Only the photo chosen last may land; a slow earlier upload is dropped.
  const latest = useRef<File | null>(null);

  const upload = async (file: File, checkpoint?: UploadedImage) => {
    latest.current = file;
    setFailed(null);
    onDiscarded?.();
    const validation = checkpoint ? null : validateImageUploadFile(file);
    const result = await uploadFile(file, checkpoint);
    if (latest.current !== file) return;
    if (result.state === "complete") {
      const photo = {
        id: imageShortcode.parse(result.image.id),
        url: result.image.url,
      };
      setValue(photo);
      onUploaded?.(photo);
    } else if (result.state === "failed")
      setFailed({
        file,
        checkpoint: result.uploadedImage,
        message:
          validation && !validation.ok
            ? validation.message
            : `Upload failed for ${file.name}. Retry or choose another photo.`,
      });
  };

  return {
    value,
    isUploading,
    failed: failed !== null && !isUploading,
    failureMessage: failed !== null && !isUploading ? failed.message : null,
    upload: (file: File) => void upload(file),
    retry: () => {
      if (failed) void upload(failed.file, failed.checkpoint);
    },
    clear: () => {
      latest.current = null;
      setFailed(null);
      onDiscarded?.();
      setValue(null);
    },
  };
}

export function ExperiencePhotoField({
  photo,
  description,
  disabled = false,
}: {
  photo: Omit<ReturnType<typeof useExperiencePhoto>, "failureMessage"> & {
    failureMessage?: string | null;
  };
  description?: string;
  disabled?: boolean;
}) {
  const { value, isUploading } = photo;
  return (
    <Row align="center" gap="md">
      {value ? (
        <MediaCover images={[value]} alt="Photo" size={72} fit="cover" />
      ) : null}
      <Stack gap="xs" className="min-w-0 flex-1">
        <FileDropField
          mode="compact"
          accept={ALLOWED_IMAGE_TYPES.join(",")}
          maxSize={MAX_IMAGE_UPLOAD_BYTES}
          disabled={disabled || isUploading}
          label={value ? "Replace photo" : "Add photo"}
          description={value ? undefined : description}
          onFilesAdded={([file]) => {
            if (file) photo.upload(file);
          }}
        />
        {isUploading ? <LoadingLine label="Uploading photo…" /> : null}
        {photo.failed ? (
          <ActionFailureNotice
            title="Couldn't upload photo"
            messages={
              photo.failureMessage
                ? [photo.failureMessage]
                : ["The photo didn't upload. Retry or choose another photo."]
            }
            onRetry={disabled || isUploading ? undefined : photo.retry}
          />
        ) : null}
        {value && !isUploading ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="self-start"
            disabled={disabled}
            onClick={photo.clear}
          >
            Remove photo
          </Button>
        ) : null}
      </Stack>
    </Row>
  );
}
