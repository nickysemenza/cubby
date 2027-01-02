import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { PhotoGrid } from "~/entity/entity-media/photo-grid";
import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { revokeAndRemoveUploadDraft } from "~/lib/presigned-upload";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { RemoveButton } from "~/ui/forms/remove-button";
import { LinkIcon } from "~/ui/icons/link.gen";
import { UploadIcon } from "~/ui/icons/upload.gen";
import { Button } from "~/ui/primitives/button";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  ALLOWED_IMAGE_TYPES_DESCRIPTION,
  type UploadedImage,
  useImageUpload,
} from "./use-image-upload";

/**
 * `/images` toolbar entry point: device file drop/picker/paste (multiple) +
 * URL import. PDFs are deliberately out of scope here (`ALLOWED_IMAGE_TYPES`
 * excludes them — image-only surfaces never accept PDFs, see
 * packages/schemas/src/image.ts).
 */
interface UploadImageDialogProps {
  /** Injectable transport seam for UI tests; production uses imageUpload. */
  operations?: Pick<
    typeof imageUpload,
    "uploadImage" | "markUploaded" | "importFromUrl"
  >;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type UploadDraft = {
  id: string;
  file: File;
  url: string;
  filename: string;
  state: "uploading" | "failed";
  uploadedImage?: UploadedImage;
};

export function UploadImageDialog({
  operations = imageUpload,
  defaultOpen = false,
  onOpenChange,
}: UploadImageDialogProps) {
  const queryClient = useQueryClient();
  const urlInputId = useId();
  const [open, setOpenState] = useState(defaultOpen);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  useEffect(() => {
    if (defaultOpen) setOpenState(true);
  }, [defaultOpen]);
  const [url, setUrl] = useState("");
  const { uploadFile, isUploading } = useImageUpload(operations);
  const [drafts, setDrafts] = useState<UploadDraft[]>([]);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const [viewingDraftIndex, setViewingDraftIndex] = useState<number | null>(
    null,
  );
  const inFlightDraftIdsRef = useRef(new Set<string>());
  const removedDraftIdsRef = useRef(new Set<string>());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  useEffect(
    () => () => {
      for (const draft of draftsRef.current) URL.revokeObjectURL(draft.url);
    },
    [],
  );

  // Single-shot mutation (unlike the multi-step file upload) — useActionMutation
  // fits: one call, one toast, one invalidation.
  const importFromUrl = useActionMutation({
    mutationFn: operations.importFromUrl.mutationOptions,
    success: "Image imported.",
    onSuccess: () => setUrl(""),
  });

  const clearDraft = (id: string) => {
    setDrafts((items) => revokeAndRemoveUploadDraft(items, id));
  };

  const uploadDraft = async (draft: UploadDraft) => {
    if (removedDraftIdsRef.current.has(draft.id)) return;
    if (inFlightDraftIdsRef.current.has(draft.id)) return;
    inFlightDraftIdsRef.current.add(draft.id);
    setDrafts((items) =>
      items.map((item) =>
        item.id === draft.id ? { ...item, state: "uploading" as const } : item,
      ),
    );
    try {
      const result = await uploadFile(draft.file, draft.uploadedImage);
      if (result.state === "complete") {
        clearDraft(draft.id);
        setStatusAnnouncement(`${result.image.filename} uploaded.`);
        void invalidateOperationTags(queryClient, ripple.image);
        toast.success(`${result.image.filename} uploaded.`);
        return;
      }
      if (result.state === "in-flight") {
        clearDraft(draft.id);
        return;
      }
      setStatusAnnouncement(`${draft.filename} upload failed.`);
      setDrafts((items) =>
        items.map((item) =>
          item.id === draft.id
            ? {
                ...item,
                state: "failed" as const,
                uploadedImage: result.uploadedImage,
              }
            : item,
        ),
      );
    } finally {
      inFlightDraftIdsRef.current.delete(draft.id);
    }
  };

  const handleFilesSelected = async (files: File[]) => {
    const newDrafts: UploadDraft[] = files.map((file, index) => ({
      id: `${file.name}-${Date.now()}-${index}`,
      file,
      url: URL.createObjectURL(file),
      filename: file.name,
      state: "uploading",
    }));
    setDrafts((items) => [...items, ...newDrafts]);
    for (const draft of newDrafts) await uploadDraft(draft);
  };

  const removeDraft = (id: string) => {
    if (inFlightDraftIdsRef.current.has(id)) return;
    removedDraftIdsRef.current.add(id);
    setViewingDraftIndex(null);
    clearDraft(id);
  };

  const handleImportUrl = () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    importFromUrl.mutate({ url: trimmed });
  };

  const busy =
    isUploading ||
    importFromUrl.isPending ||
    drafts.some((draft) => draft.state === "uploading");

  return (
    <Overlay
      open={open}
      onOpenChange={setOpen}
      title="Upload photos"
      description="Upload without attaching yet, or import from a URL. Unattached photos surface in Needs you until linked."
      size="md"
      trigger={
        <DialogTrigger
          render={
            <Button>
              <UploadIcon className="size-3.5" />
              Upload
            </Button>
          }
        />
      }
    >
      <div
        onPaste={(event) => {
          if (busy) return;
          const files = Array.from(event.clipboardData?.files ?? []).filter(
            (file) => file.type.startsWith("image/"),
          );
          if (files.length > 0) {
            event.preventDefault();
            void handleFilesSelected(files);
          }
        }}
      >
        <Stack gap="md">
          <output className="sr-only">{statusAnnouncement}</output>
          <fieldset className="space-y-1.5">
            <legend className="text-sm leading-none font-medium">
              From your device
            </legend>
            <FileDropField
              accept="image/*"
              label="Choose images"
              description={ALLOWED_IMAGE_TYPES_DESCRIPTION}
              mode="compact"
              multiple
              onFilesAdded={(files) => void handleFilesSelected(files)}
              disabled={busy}
            />
            {drafts.length > 0 ? (
              <PhotoGrid
                imageUrl={(image) => image.url}
                images={drafts}
                className="mt-2"
                onSelect={(_draft, index) => setViewingDraftIndex(index)}
                renderOverlay={(draft) => (
                  <>
                    <RemoveButton
                      type="button"
                      size="icon-sm"
                      aria-label={`Remove ${draft.filename}`}
                      onClick={() => removeDraft(draft.id)}
                      disabled={draft.state === "uploading"}
                      className="absolute top-1 right-1 z-20 bg-sheet/95"
                    />
                    <div className="absolute inset-x-1 bottom-1 z-20 flex items-center justify-between gap-1 rounded-chip border border-border bg-sheet/95 p-1 text-xs">
                      <span className="truncate">
                        {draft.state === "uploading"
                          ? "Uploading…"
                          : "Upload failed"}
                      </span>
                      {draft.state === "failed" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          aria-label={`Retry uploading ${draft.filename}`}
                          onClick={() => void uploadDraft(draft)}
                          disabled={busy}
                        >
                          Retry
                        </Button>
                      ) : null}
                    </div>
                  </>
                )}
              />
            ) : null}
            <PhotoViewer
              imageUrl={(image) => image.url}
              images={drafts}
              index={viewingDraftIndex}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) setViewingDraftIndex(null);
              }}
              onIndexChange={setViewingDraftIndex}
            />
          </fieldset>
          <Stack gap="xs">
            <Label htmlFor={urlInputId}>From a URL</Label>
            <Row gap="sm">
              <Input
                id={urlInputId}
                type="url"
                placeholder="https://example.com/photo.jpg"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleImportUrl();
                  }
                }}
                disabled={busy}
                className="flex-1"
              />
              <Button
                type="button"
                variant="secondary"
                onClick={handleImportUrl}
                disabled={busy || !url.trim()}
              >
                <LinkIcon className="size-3.5" />
                Import
              </Button>
            </Row>
          </Stack>
        </Stack>
      </div>
    </Overlay>
  );
}
