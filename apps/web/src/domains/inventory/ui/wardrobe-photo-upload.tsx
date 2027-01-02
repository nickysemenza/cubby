import type { RunShortcode } from "@cubby/schemas/identifiers";
import { ALLOWED_IMAGE_TYPES } from "@cubby/schemas/values/image-types";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { validateImageUploadFile } from "~/domains/image/ui/use-image-upload";
import { browserEntityDetailLink } from "~/entity/entity-identity";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { putPresignedObject } from "~/lib/presigned-upload";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";

const chunkSize = 20;

async function describePhoto(file: File, position: number) {
  const validation = validateImageUploadFile(file);
  if (!validation.ok) throw new Error(validation.message);
  const bitmap = await createImageBitmap(file, {
    imageOrientation: "none",
  }).catch(() => {
    throw new Error(`Could not read ${file.name} in this browser.`);
  });
  const { width, height } = bitmap;
  bitmap.close();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await file.arrayBuffer(),
  );
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    file,
    item: {
      clientId: String(position),
      filename: file.name,
      contentType: validation.contentType,
      size: file.size,
      width,
      height,
      sha256,
    },
  };
}

type Upload = {
  id: string;
  files: File[];
  prepared?: Awaited<ReturnType<typeof describePhoto>>[];
  position: number;
};

async function uploadPhotos(attempt: Upload): Promise<RunShortcode> {
  if (!attempt.prepared) {
    const described = await mapConcurrently(attempt.files, 3, describePhoto);
    const seen = new Set<string>();
    attempt.prepared = described.filter(({ item }) => {
      if (seen.has(item.sha256)) return false;
      seen.add(item.sha256);
      return true;
    });
  }

  const prepared = attempt.prepared;
  const clientBatchId = attempt.id;
  const { runId } = await photoImport.createRun.call({
    processor: "cubby",
    clientBatchId,
    imageCount: prepared.length,
  });

  for (; attempt.position < prepared.length; attempt.position += chunkSize) {
    const start = attempt.position;
    const chunk = prepared.slice(start, start + chunkSize);
    const staged = await photoImport.stageUpload.call({
      runId,
      clientBatchId,
      items: chunk.map(({ item }) => item),
    });
    const images = await mapConcurrently(
      chunk,
      4,
      async ({ file, item }, index) => {
        const stagedItem = staged.items.find(
          ({ clientId }) => clientId === item.clientId,
        );
        if (!stagedItem || stagedItem.kind === "failed")
          throw new Error(`Could not stage ${file.name}.`);
        if (stagedItem.kind === "upload")
          await putPresignedObject(
            stagedItem.uploadUrl,
            file,
            item.contentType,
          );
        return {
          imageId: stagedItem.imageId,
          clientId: item.clientId,
          position: start + index,
          width: item.width,
          height: item.height,
          sha256: item.sha256,
        };
      },
    );
    await photoImport.finalizeUpload.call({ runId, clientBatchId, images });
  }

  await photoImport.sealBatch.call({ runId, clientBatchId });
  return runId;
}

export function useWardrobePhotoUpload() {
  const input = useRef<HTMLInputElement>(null);
  const attempt = useRef<Upload | null>(null);
  const sending = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>();
  const [run, setRun] = useState<RunShortcode>();

  async function submit(upload: Upload) {
    if (sending.current) return;
    sending.current = true;
    setLoading(true);
    setError(undefined);
    setRun(undefined);
    try {
      setRun(await uploadPhotos(upload));
      attempt.current = null;
    } catch (failure) {
      setError(failure);
    } finally {
      sending.current = false;
      setLoading(false);
    }
  }

  const openPicker = () => input.current?.click();
  const retry = () => {
    if (attempt.current) void submit(attempt.current);
  };

  const fileInput = (
    <input
      ref={input}
      type="file"
      multiple
      accept={ALLOWED_IMAGE_TYPES.join(",")}
      aria-label="Choose wardrobe photos"
      hidden
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (!files.length) return;
        attempt.current = { id: crypto.randomUUID(), files, position: 0 };
        void submit(attempt.current);
      }}
    />
  );

  return { loading, error, run, openPicker, retry, fileInput };
}

export function WardrobePhotoUploadButton({
  loading,
  onClick,
}: {
  loading: boolean;
  onClick: () => void;
}) {
  return (
    <Button disabled={loading} onClick={onClick} className="max-md:min-h-11">
      <CameraIcon aria-hidden />
      {loading ? "Adding photos…" : "Add photos"}
    </Button>
  );
}

export function WardrobePhotoUploadFeedback({
  error,
  loading,
  run,
  onRetry,
}: {
  error: unknown;
  loading: boolean;
  run: RunShortcode | undefined;
  onRetry: () => void;
}) {
  if (error == null && !run) return null;
  return (
    <div className="border-t border-border px-3 py-2 md:px-5">
      {error != null && (
        <InlineLoadFailure
          title="photo upload"
          error={error}
          isRetrying={loading}
          onRetry={onRetry}
        />
      )}
      {run && (
        <Link
          {...browserEntityDetailLink("run", run)}
          className="inline-block text-sm text-link underline"
        >
          Review photo import
        </Link>
      )}
    </div>
  );
}
