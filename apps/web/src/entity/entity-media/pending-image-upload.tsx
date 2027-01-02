import type { EntityImage } from "@cubby/schemas/entity";
import { ALLOWED_IMAGE_TYPES } from "@cubby/schemas/image";
import {
  productImagePurpose,
  type ProductImagePurpose,
} from "@cubby/schemas/image-summary";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation } from "@tanstack/react-query";
import { cn } from "cn";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { z } from "zod";

import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import {
  putPresignedObject,
  revokeAndRemoveUploadDraft,
} from "~/lib/presigned-upload";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { RemoveButton } from "~/ui/forms/remove-button";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { PrimaryIcon } from "~/ui/icons/primary.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { PhotoCornerPill } from "./entity-media-section";
import { PhotoGrid } from "./photo-grid";
import { PhotoViewer } from "./photo-viewer";

const imageContentTypeSchema = z.enum(ALLOWED_IMAGE_TYPES);

const SOURCE_OPTIONS: readonly PickerOption[] = [
  { value: "own", label: "Our photo" },
  { value: "catalog", label: "Catalog image" },
  { value: "unknown", label: "Unknown" },
];

const PURPOSE_OPTIONS: readonly PickerOption[] = [
  { value: "item", label: "Item photo" },
  { value: "packaging", label: "Packaging photo" },
  { value: "label", label: "Label photo" },
];

export interface PendingImage {
  id: string;
  url: string;
  filename: string;
  key: string;
  /** Product-only attachment role, selected before this pending image attaches. */
  purpose?: ProductImagePurpose;
}

interface UploadDraft {
  id: string;
  file: File;
  url: string;
  filename: string;
  state: "uploading" | "failed";
  error?: string;
}

const EMPTY_IMAGES: PendingImage[] = [];
const ACCEPTED_IMAGE_TYPES = ALLOWED_IMAGE_TYPES.join(",");

type PreviewSelection = { group: "draft" | "pending" | "existing"; id: string };

function PendingPhotoPreview({
  viewing,
  setViewing,
  groups,
}: {
  viewing: PreviewSelection | null;
  setViewing: (selection: PreviewSelection | null) => void;
  groups: Record<
    PreviewSelection["group"],
    Pick<PendingImage, "id" | "url" | "filename">[]
  >;
}) {
  if (!viewing) return null;
  const images = groups[viewing.group];
  const index = images.findIndex((image) => image.id === viewing.id);
  return (
    <PhotoViewer
      coverMode={viewing.group === "existing" ? undefined : "none"}
      imageUrl={(image) => image.url}
      images={images}
      index={index < 0 ? null : index}
      onOpenChange={(open) => {
        if (!open) setViewing(null);
      }}
      onIndexChange={(index) => {
        const image = images[index];
        if (image) setViewing({ ...viewing, id: image.id });
      }}
      detailLink={
        viewing.group === "existing"
          ? (image) => ({ shortcode: image.id })
          : undefined
      }
    />
  );
}

interface PendingImageUploadProps {
  entityKind: EntityImage;
  onImagesChange?: (images: PendingImage[]) => void;
  onPendingChange?: (pending: boolean) => void;
  existingImages?: PendingImage[];
  onExistingImagesRemove?: (removedImageIds: string[]) => void;
  /** Product-only explicit role corrections for already-attached photos. */
  onExistingImagesPurposeChange?: (
    purposes: Record<string, ProductImagePurpose>,
  ) => void;
  // Report the full display order of the remaining existing images after a
  // reorder (first = cover). Reorder controls render only when provided.
  onExistingImagesReorder?: (orderedImageIds: string[]) => void;
  className?: string;
  // When set, automatically import this URL once (e.g. an image found by the
  // recipe scraper). Re-imports only when the value changes to a new URL.
  autoImportUrl?: string | null;
  /** Injectable transport seam for UI tests; production keeps the real operations. */
  operations?: Pick<typeof imageUpload, "uploadImage" | "importFromUrl">;
}

export function PendingImageUpload({
  entityKind,
  onImagesChange,
  onPendingChange,
  existingImages = EMPTY_IMAGES,
  onExistingImagesRemove,
  onExistingImagesPurposeChange,
  onExistingImagesReorder,
  className = "",
  autoImportUrl,
  operations = imageUpload,
}: PendingImageUploadProps) {
  const [uploadDrafts, setUploadDrafts] = useState<UploadDraft[]>([]);
  const uploading = uploadDrafts.some((draft) => draft.state === "uploading");
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const pendingImagesRef = useRef<PendingImage[]>([]);
  const onImagesChangeRef = useRef(onImagesChange);
  onImagesChangeRef.current = onImagesChange;
  const [removedExistingImageIds, setRemovedExistingImageIds] = useState<
    string[]
  >([]);
  const removedExistingImageIdsRef = useRef<string[]>([]);
  const onExistingImagesRemoveRef = useRef(onExistingImagesRemove);
  onExistingImagesRemoveRef.current = onExistingImagesRemove;
  const [existingPurposeChanges, setExistingPurposeChanges] = useState<
    Record<string, ProductImagePurpose>
  >({});
  const existingPurposeChangesRef = useRef<Record<string, ProductImagePurpose>>(
    {},
  );
  const onExistingImagesPurposeChangeRef = useRef(
    onExistingImagesPurposeChange,
  );
  onExistingImagesPurposeChangeRef.current = onExistingImagesPurposeChange;
  const [existingOrder, setExistingOrder] = useState<string[]>([]);
  const existingById = new Map(
    existingImages
      .filter((image) => !removedExistingImageIds.includes(image.id))
      .map((image) => [
        image.id,
        {
          ...image,
          purpose: existingPurposeChanges[image.id] ?? image.purpose,
        },
      ]),
  );
  const currentExistingImages = [
    ...new Set([...existingOrder, ...existingById.keys()]),
  ].flatMap((id) => {
    const image = existingById.get(id);
    return image ? [image] : [];
  });

  const [imageUrl, setImageUrl] = useState("");
  const [source, setSource] = useState<"own" | "catalog" | "unknown">("own");
  const [purpose, setPurpose] = useState<ProductImagePurpose>("item");
  const [importCount, setImportCount] = useState(0);
  const importing = importCount > 0;
  const pending = uploadDrafts.length > 0 || importing;
  useLayoutEffect(() => {
    onPendingChange?.(pending);
  }, [onPendingChange, pending]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const uploadDraftsRef = useRef(uploadDrafts);
  // In-flight uploads by draft id; removing a draft aborts its PUT.
  const uploadAbortsRef = useRef(new Map<string, AbortController>());
  const [viewing, setViewing] = useState<PreviewSelection | null>(null);
  uploadDraftsRef.current = uploadDrafts;

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const uploads = uploadAbortsRef.current;
    return () => {
      mounted.current = false;
      for (const controller of uploads.values()) controller.abort();
      for (const draft of uploadDraftsRef.current)
        URL.revokeObjectURL(draft.url);
    };
  }, []);

  // Every asynchronous source (scraper, URL, camera, file drop, paste) meets
  // at this one append/remove seam. Reading the ref before publishing the
  // state keeps completions composable instead of letting the last closure win.
  const replacePendingImages = useCallback(
    (update: (current: PendingImage[]) => PendingImage[]) => {
      const next = update(pendingImagesRef.current);
      pendingImagesRef.current = next;
      setPendingImages(next);
      onImagesChangeRef.current?.(next);
    },
    [],
  );

  const uploadImageMutation = useMutation(
    operations.uploadImage.mutationOptions({
      // No toast here: `uploadFile`/`runUpload` below already turn any
      // failure into one `showErrorToast`; a populated `onError` would
      // additionally trigger the global toast.
      onError: () => {},
    }),
  );

  const importFromUrlMutation = useMutation(
    operations.importFromUrl.mutationOptions({
      // No toast here: `importUrl`'s catch below already turns any failure
      // into one `showErrorToast`; a populated `onError` would additionally
      // trigger the global toast.
      onError: () => {},
    }),
  );

  // Import an image from an explicit URL (shared by the manual input and the
  // scraper auto-import).
  const importUrl = useCallback(
    async (rawUrl: string, { silent = false }: { silent?: boolean } = {}) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;

      if (!URL.canParse(trimmed)) {
        if (!silent) toast.error("Enter a valid URL");
        return;
      }

      setImportCount((count) => count + 1);
      try {
        const result = await importFromUrlMutation.mutateAsync({
          url: trimmed,
          entityKind,
        });

        if (!mounted.current) return;
        const newImage: PendingImage = {
          id: result.imageId,
          url: result.url,
          filename: result.filename,
          key: result.key,
          purpose: entityKind === "PRODUCT" ? purpose : undefined,
        };

        replacePendingImages((current) => [...current, newImage]);
        setImageUrl("");
        toast.success("Photo added.");
      } catch (error) {
        if (mounted.current && !silent) showErrorToast(error, "Import failed");
      } finally {
        if (mounted.current) setImportCount((count) => count - 1);
      }
    },
    [entityKind, importFromUrlMutation, purpose, replacePendingImages],
  );

  const handleImportFromUrl = useCallback(
    () => importUrl(imageUrl),
    [importUrl, imageUrl],
  );

  // Auto-import a scraper-provided image URL once per distinct value. Failures
  // are silent here — the recipe is the primary import; the image is best-effort.
  const [autoImported, setAutoImported] = useState<string | null>(null);
  useEffect(() => {
    if (autoImportUrl && autoImportUrl !== autoImported) {
      setAutoImported(autoImportUrl);
      void importUrl(autoImportUrl, { silent: true });
    }
  }, [autoImportUrl, autoImported, importUrl]);

  const uploadFile = useCallback(
    async (file: File, signal: AbortSignal): Promise<PendingImage> => {
      const contentType = imageContentTypeSchema.safeParse(file.type);
      if (!contentType.success) {
        throw new Error(
          `Unsupported image type: ${file.type}. Allowed: JPEG, PNG, GIF, WebP, HEIC.`,
        );
      }

      const initResult = await uploadImageMutation.mutateAsync({
        filename: file.name,
        contentType: contentType.data,
        size: file.size,
        entityKind,
        source,
      });

      signal.throwIfAborted();
      await putPresignedObject(initResult.uploadUrl, file, contentType.data, {
        signal,
      });

      return {
        id: initResult.imageId,
        url: initResult.url,
        filename: file.name,
        key: initResult.key,
        purpose: entityKind === "PRODUCT" ? purpose : undefined,
      };
    },
    [entityKind, purpose, source, uploadImageMutation],
  );

  const runUpload = useCallback(
    async (draftId: string, file: File) => {
      if (uploadAbortsRef.current.has(draftId)) return;
      const controller = new AbortController();
      uploadAbortsRef.current.set(draftId, controller);
      setUploadDrafts((drafts) =>
        drafts.map((draft) =>
          draft.id === draftId
            ? { ...draft, state: "uploading" as const, error: undefined }
            : draft,
        ),
      );
      try {
        const uploaded = await uploadFile(file, controller.signal);
        if (controller.signal.aborted) return;
        setUploadDrafts((drafts) =>
          revokeAndRemoveUploadDraft(drafts, draftId),
        );
        replacePendingImages((current) =>
          current.some((image) => image.id === uploaded.id)
            ? current
            : [...current, uploaded],
        );
        toast.success("Photo added.");
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = getErrorMessage(error);
        setUploadDrafts((drafts) =>
          drafts.map((draft) =>
            draft.id === draftId
              ? { ...draft, state: "failed" as const, error: message }
              : draft,
          ),
        );
        showErrorToast(error, "Upload failed");
      } finally {
        uploadAbortsRef.current.delete(draftId);
      }
    },
    [replacePendingImages, uploadFile],
  );

  const beginUpload = useCallback(
    (file: File) => {
      const suffix = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`;
      const id = `${file.name}-${suffix}`;
      const draft: UploadDraft = {
        id,
        file,
        url: URL.createObjectURL(file),
        filename: file.name,
        state: "uploading",
      };
      setUploadDrafts((drafts) => [...drafts, draft]);
      void runUpload(id, file);
    },
    [runUpload],
  );

  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      // Document listeners still receive clipboard events while the editor is inert.
      if (uploading || importing || cameraInputRef.current?.closest("[inert]"))
        return;

      const items = e.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;

          e.preventDefault();

          const extension = item.type.split("/")[1] || "png";
          const namedFile = new File(
            [file],
            `pasted-image-${Date.now()}.${extension}`,
            { type: file.type },
          );

          beginUpload(namedFile);
          return;
        }
      }
    };

    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [beginUpload, uploading, importing]);

  const handleFileUpload = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) {
        toast.error("Select a file to upload");
        return;
      }

      beginUpload(file);

      if (cameraInputRef.current) {
        cameraInputRef.current.value = "";
      }
    },
    [beginUpload],
  );

  const handleSelectedImages = useCallback(
    (files: File[]) => {
      for (const file of files) beginUpload(file);
    },
    [beginUpload],
  );

  const removeUploadDraft = useCallback((draftId: string) => {
    uploadAbortsRef.current.get(draftId)?.abort();
    setUploadDrafts((drafts) => revokeAndRemoveUploadDraft(drafts, draftId));
  }, []);

  const removeImage = useCallback(
    (imageId: string) => {
      replacePendingImages((current) =>
        current.filter((image) => image.id !== imageId),
      );
    },
    [replacePendingImages],
  );

  const removeExistingImage = useCallback((imageId: string) => {
    if (!removedExistingImageIdsRef.current.includes(imageId)) {
      const updatedRemovedIds = [
        ...removedExistingImageIdsRef.current,
        imageId,
      ];
      removedExistingImageIdsRef.current = updatedRemovedIds;
      setRemovedExistingImageIds(updatedRemovedIds);
      onExistingImagesRemoveRef.current?.(updatedRemovedIds);
    }
    if (existingPurposeChangesRef.current[imageId]) {
      const next = { ...existingPurposeChangesRef.current };
      delete next[imageId];
      existingPurposeChangesRef.current = next;
      setExistingPurposeChanges(next);
      onExistingImagesPurposeChangeRef.current?.(next);
    }
  }, []);

  const setExistingImagePurpose = useCallback(
    (imageId: string, purpose: ProductImagePurpose) => {
      const next = { ...existingPurposeChangesRef.current, [imageId]: purpose };
      existingPurposeChangesRef.current = next;
      setExistingPurposeChanges(next);
      onExistingImagesPurposeChangeRef.current?.(next);
    },
    [],
  );

  const moveExistingImage = useCallback(
    (imageId: string, target: "front" | "left" | "right") => {
      const idx = currentExistingImages.findIndex((img) => img.id === imageId);
      if (idx === -1) return;
      const next = [...currentExistingImages];
      const [moved] = next.splice(idx, 1);
      if (!moved) return;
      const to =
        target === "front"
          ? 0
          : target === "left"
            ? Math.max(0, idx - 1)
            : Math.min(next.length, idx + 1);
      next.splice(to, 0, moved);
      const order = next.map((img) => img.id);
      setExistingOrder(order);
      onExistingImagesReorder?.(order);
    },
    [currentExistingImages, onExistingImagesReorder],
  );

  return (
    <div className={cn("space-y-4", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <FileDropField
          accept={ACCEPTED_IMAGE_TYPES}
          label="Choose image"
          mode="compact"
          onFilesAdded={handleSelectedImages}
          multiple
          disabled={uploading || importing}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleFileUpload}
          disabled={uploading || importing}
          hidden
        />
        <Button
          type="button"
          onClick={() => cameraInputRef.current?.click()}
          disabled={uploading || importing}
        >
          <CameraIcon aria-hidden="true" className="mr-2 size-4" />
          Camera
        </Button>
        <Input
          type="url"
          aria-label="Photo URL"
          placeholder="https://example.com/photo.jpg"
          value={imageUrl}
          onChange={(e) => setImageUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleImportFromUrl();
            }
          }}
          disabled={importing || uploading}
          className="min-w-40 flex-1 basis-40"
        />
        <Button
          type="button"
          onClick={handleImportFromUrl}
          disabled={importing || uploading || !imageUrl.trim()}
        >
          <LinkIcon aria-hidden="true" className="mr-2 size-4" />
          Import
        </Button>
        <Picker
          mode="choose"
          label="Photo source"
          className="w-auto"
          options={SOURCE_OPTIONS}
          value={source}
          onValueChange={(value) =>
            setSource(
              value === "own" || value === "catalog" ? value : "unknown",
            )
          }
        />
        {entityKind === "PRODUCT" && (
          <Picker
            mode="choose"
            label="Attach as"
            className="w-auto"
            options={PURPOSE_OPTIONS}
            value={purpose}
            onValueChange={(value) =>
              setPurpose(productImagePurpose.catch("item").parse(value))
            }
          />
        )}
      </div>

      {(uploading || importing) && (
        <LoadingLine
          align="center"
          label={importing ? "Importing…" : "Uploading…"}
          className="py-2"
        />
      )}

      {uploadDrafts.length > 0 && (
        <div className="space-y-2">
          <Label>Uploading images</Label>
          <PhotoGrid
            imageUrl={(image) => image.url}
            images={uploadDrafts}
            onSelect={(image) => setViewing({ group: "draft", id: image.id })}
            renderOverlay={(draft) => (
              <div
                className={cn(
                  "absolute inset-x-1 bottom-1 z-20 flex gap-1 rounded-chip bg-sheet/95 p-1 text-xs shadow-xs",
                  draft.state === "failed"
                    ? "flex-col items-stretch"
                    : "items-center justify-between",
                )}
              >
                {draft.state === "uploading" ? (
                  <span>Uploading…</span>
                ) : (
                  <span
                    className="line-clamp-2 text-2xs leading-tight text-destructive"
                    title={draft.error}
                  >
                    Upload failed
                  </span>
                )}
                <div className="flex shrink-0 items-center justify-between gap-1">
                  {draft.state === "failed" ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => void runUpload(draft.id, draft.file)}
                    >
                      Retry
                    </Button>
                  ) : null}
                  <RemoveButton
                    type="button"
                    size="icon"
                    className="size-6"
                    aria-label={`Remove ${draft.filename}`}
                    onClick={() => removeUploadDraft(draft.id)}
                  />
                </div>
              </div>
            )}
          />
        </div>
      )}

      {pendingImages.length > 0 && (
        <div className="space-y-2">
          <Label>New images</Label>
          <PhotoGrid
            imageUrl={(image) => image.url}
            images={pendingImages}
            onSelect={(image) => setViewing({ group: "pending", id: image.id })}
            renderOverlay={(image) => (
              <TileOverlay
                remove={{
                  "aria-label": `Remove ${image.filename}`,
                  title: `Remove ${image.filename}`,
                  onClick: () => removeImage(image.id),
                }}
              />
            )}
          />
        </div>
      )}

      {currentExistingImages.length > 0 && (
        <div className="space-y-2">
          <Label>Existing images</Label>
          <PhotoGrid
            imageUrl={(image) => image.url}
            images={currentExistingImages}
            onSelect={(image) =>
              setViewing({ group: "existing", id: image.id })
            }
            renderOverlay={(image, index) => (
              <>
                <TileOverlay
                  remove={{
                    "aria-label": `Remove ${image.filename}`,
                    title: `Remove ${image.filename}`,
                    onClick: () => removeExistingImage(image.id),
                  }}
                />
                {onExistingImagesReorder && index === 0 && (
                  <PhotoCornerPill isCover />
                )}
                {entityKind === "PRODUCT" && (
                  <Picker
                    mode="choose"
                    compact
                    label={`Attachment role for ${image.filename}`}
                    className="absolute inset-x-1 bottom-1 z-20 bg-background/90"
                    options={PURPOSE_OPTIONS}
                    value={image.purpose ?? "item"}
                    onValueChange={(value) =>
                      setExistingImagePurpose(
                        image.id,
                        productImagePurpose.catch("item").parse(value),
                      )
                    }
                  />
                )}
                {onExistingImagesReorder &&
                  currentExistingImages.length > 1 && (
                    <div
                      className={cn(
                        "absolute left-1 z-20 flex gap-1 pointer-coarse:gap-2",
                        entityKind === "PRODUCT" ? "bottom-8" : "bottom-1",
                      )}
                    >
                      {index > 0 ? (
                        <>
                          <Button
                            type="button"
                            variant="secondary"
                            size="icon"
                            className="size-6 rounded-full p-1"
                            aria-label={`Make ${image.filename} cover`}
                            title="Make cover"
                            onClick={() => moveExistingImage(image.id, "front")}
                          >
                            <PrimaryIcon
                              aria-hidden="true"
                              className="size-4"
                            />
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="icon"
                            className="size-6 rounded-full p-1"
                            aria-label={`Move ${image.filename} earlier`}
                            title="Move earlier"
                            onClick={() => moveExistingImage(image.id, "left")}
                          >
                            <ChevronLeftIcon
                              aria-hidden="true"
                              className="size-4"
                            />
                          </Button>
                        </>
                      ) : null}
                      {index < currentExistingImages.length - 1 && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="icon"
                          className="size-6 rounded-full p-1"
                          aria-label={`Move ${image.filename} later`}
                          title="Move later"
                          onClick={() => moveExistingImage(image.id, "right")}
                        >
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="size-4"
                          />
                        </Button>
                      )}
                    </div>
                  )}
              </>
            )}
          />
        </div>
      )}
      <PendingPhotoPreview
        viewing={viewing}
        setViewing={setViewing}
        groups={{
          draft: uploadDrafts,
          pending: pendingImages,
          existing: currentExistingImages,
        }}
      />
    </div>
  );
}
