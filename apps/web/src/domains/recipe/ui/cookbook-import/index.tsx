import type { Extraction, Progress } from "@cubby/recipebridge/cookbook";
import {
  cookbookExtractionSchema,
  cookbookRunReportSchema,
  type ArchiveImageRef,
  type CookbookExtraction,
  type CookbookRecipe,
} from "@cubby/schemas/cookbook";
import {
  cookbookShortcode,
  type ImageShortcode,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import {
  ALLOWED_IMAGE_TYPES,
  type AllowedImageType,
} from "@cubby/schemas/image";
import {
  cookbookBundleManifestSchema,
  type CookbookImportItemResult,
  type CookbookImportSummary,
} from "@cubby/schemas/import-recipe";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { useBulkStream } from "~/entity/hooks/use-bulk-stream";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { recipeStreams } from "~/integrations/tanstack-query/generated/domains/recipeStreams.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { encodeBase64 } from "~/lib/base64";
import {
  createConcurrencyLimiter,
  mapConcurrently,
} from "~/lib/concurrency-limiter";
import {
  addWithDependencies,
  flattenRecipes,
  topoOrder,
} from "~/lib/cookbook-graph";
import { useNavigationGuard } from "~/lib/hooks/use-navigation-guard";
import {
  PresignedUploadError,
  putPresignedObject,
} from "~/lib/presigned-upload";
import { wasm } from "~/lib/wasm";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import {
  advanceCountedProgress,
  startCountedProgress,
} from "~/ui/primitives/progress-eta";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { BookGroupCard } from "./book-group-card";
import type { CookbookBundleWorker } from "./bundle-worker";
import { CookbookDropzone } from "./cookbook-dropzone";
import type {
  CookbookExtractCallbacks,
  CookbookExtractionWorker,
  OpenedBookInfo,
  WorkerImageData,
} from "./cookbook-worker";
import { CookbookRunPill } from "./extract-status";
import { asStoredExtraction, toBookEstimate } from "./extraction-result";
import { deriveBookName } from "./import-helpers";
import { extractOptions } from "./options";
import {
  discardBookPhotoResources,
  resetReextractedBook,
  shouldPreparePhoto,
} from "./photo-lifecycle";
import { heroPhoto, recipePhotos, selectedPhotoItemIds } from "./photos";
import { triageImagePayload } from "./triage-image";
import type {
  Book,
  ExtractLiveState,
  ExtractPhase,
  ImportResult,
  PhotoResult,
} from "./types";

const isAllowedImageType = (value: string): value is AllowedImageType =>
  ALLOWED_IMAGE_TYPES.some((type) => type === value);

interface RunProgressPayload {
  phase: string;
  label: string;
  unit: string;
  processed: number;
  total: number | null;
  failures?: number;
  detail?: string;
  finished?: boolean;
}

const createInitialExtractLiveState = (
  sectionCount: number,
): ExtractLiveState => ({
  startingRun: true,
  activeStage: "triage",
  triage: { done: 0, total: sectionCount, inFlight: 0 },
  images: { done: 0, total: 0, inFlight: 0 },
  extractProgress: null,
  progress: null,
});

const snapshotExtractLiveState = (
  liveState: ExtractLiveState,
): ExtractLiveState => ({
  startingRun: liveState.startingRun,
  activeStage: liveState.activeStage,
  triage: { ...liveState.triage },
  images: { ...liveState.images },
  extractProgress: liveState.extractProgress,
  progress: liveState.progress,
});

const EXTRACT_PROGRESS_PHASES = new Set([
  "extract",
  "crosscheck",
  "second_opinion",
  "escalation",
]);

const IMAGE_PROGRESS_PHASES = new Set([
  "assemble",
  "images",
  "refs",
  "names",
  "parse",
  "done",
]);

function applyExtractProgressUpdate(
  liveState: ExtractLiveState,
  progress: Progress,
  reportProgress: (payload: RunProgressPayload, force?: boolean) => void,
): void {
  liveState.startingRun = false;
  liveState.progress = progress;
  const phase: string = progress.phase;
  if (phase === "triage") {
    liveState.activeStage = "triage";
    liveState.triage.startedAtMs ??= Date.now();
    liveState.triage.done = Math.max(liveState.triage.done, progress.done);
    liveState.triage.total = Math.max(liveState.triage.total, progress.total);
    return;
  }
  if (EXTRACT_PROGRESS_PHASES.has(phase)) {
    liveState.activeStage = "extract";
    liveState.extractProgress = progress;
    reportProgress({
      phase: "extract",
      label: "Extracting recipes",
      unit: "chunks",
      processed: progress.done,
      total: progress.total > 0 ? progress.total : null,
      failures: progress.failed,
      detail: `${progress.recipes_so_far} recipes so far`,
    });
    return;
  }
  if (IMAGE_PROGRESS_PHASES.has(phase)) {
    liveState.activeStage = "images";
    if ((phase === "assemble" || phase === "images") && progress.total > 0) {
      liveState.images.startedAtMs ??= Date.now();
      liveState.images.done = Math.max(liveState.images.done, progress.done);
      liveState.images.total = Math.max(liveState.images.total, progress.total);
    }
  }
}

function formatStructuredExtractResponse<T>(response: {
  input: T;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
  };
  truncated?: boolean;
  actual_model?: string;
}) {
  // Never emit own keys with `undefined` values: serde_wasm_bindgen
  // rejects explicit `{ usage: undefined }` as a unit value.
  return {
    input: response.input,
    ...(response.usage
      ? {
          usage: {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            cache_read_input_tokens: response.usage.cache_read_tokens ?? 0,
            cache_creation_input_tokens: response.usage.cache_write_tokens ?? 0,
          },
        }
      : {}),
    ...(response.truncated !== undefined
      ? { truncated: response.truncated }
      : {}),
    ...(response.actual_model !== undefined
      ? { actual_model: response.actual_model }
      : {}),
  };
}

function resolveBundlePhotoFilename(
  manifest: NonNullable<Book["bundleManifest"]>,
  photoPath: string,
): string {
  return (
    manifest.images
      .find((asset) => asset.source_path === photoPath)
      ?.path.split("/")
      .at(-1) ??
    photoPath.split("/").at(-1) ??
    "recipe-photo"
  );
}

async function readPhotoForUpload(params: {
  book: Book;
  id: string;
  photo: ArchiveImageRef;
  isHero: boolean;
  bundleWorker?: CookbookBundleWorker;
  readArchiveImage: (
    source: string,
    path: string,
  ) => Promise<WorkerImageData | null>;
  setPhotoPreview: (
    source: string,
    id: string,
    bytes: Uint8Array,
    mime: AllowedImageType,
  ) => void;
}): Promise<{ bytes: Uint8Array; mime: AllowedImageType; filename: string }> {
  const { book, id, photo, isHero, bundleWorker } = params;
  if (book.bundleManifest && bundleWorker) {
    const bytes = await bundleWorker.readImage(photo.path);
    if (!isAllowedImageType(photo.mime)) {
      throw new Error(`Unsupported bundle image type: ${photo.mime}`);
    }
    return {
      bytes,
      mime: photo.mime,
      filename: resolveBundlePhotoFilename(book.bundleManifest, photo.path),
    };
  }
  const extracted = await params.readArchiveImage(book.source, photo.path);
  if (!extracted) {
    throw new Error(`The archive does not contain ${photo.path}.`);
  }
  const resolvedMime = isAllowedImageType(extracted.mime)
    ? extracted.mime
    : photo.mime;
  if (!isAllowedImageType(resolvedMime)) {
    throw new Error(`Unsupported image type: ${resolvedMime}`);
  }
  if (isHero)
    params.setPhotoPreview(book.source, id, extracted.bytes, resolvedMime);
  return {
    bytes: extracted.bytes,
    mime: resolvedMime,
    filename: photo.path.split("/").at(-1) || "recipe-photo",
  };
}

async function attachExtraStagedPhotos(params: {
  stagedRest: ReadonlyArray<{
    photo: ArchiveImageRef;
    uploadId: ImageShortcode;
  }>;
  attachStaged: (entry: {
    photo: ArchiveImageRef;
    uploadId: ImageShortcode;
  }) => Promise<{ cleanupWarning?: string }>;
  signal?: AbortSignal;
  initialWarning?: string;
}): Promise<string | undefined> {
  let cleanupWarning = params.initialWarning;
  if (params.stagedRest.length === 0) return cleanupWarning;
  const extraOutcomes = await mapConcurrently(
    params.stagedRest,
    3,
    async (extra) => {
      try {
        return { ok: true as const, result: await params.attachStaged(extra) };
      } catch (error) {
        return {
          ok: false as const,
          message: params.signal?.aborted
            ? "Photo upload cancelled"
            : getErrorMessage(error),
        };
      }
    },
  );
  const extraErrors: string[] = [];
  for (const extra of extraOutcomes) {
    if (extra.ok) {
      if (!cleanupWarning && extra.result.cleanupWarning) {
        cleanupWarning = extra.result.cleanupWarning;
      }
    } else {
      extraErrors.push(extra.message);
    }
  }
  if (extraErrors.length > 0 && !cleanupWarning) {
    cleanupWarning = `Hero photo attached, but ${extraErrors.length} extra photo${extraErrors.length === 1 ? "" : "s"} failed: ${extraErrors[0]}`;
  }
  return cleanupWarning;
}

const cookbookFileKind = (filename: string): "epub" | "pdf" | null => {
  if (/\.epub$/i.test(filename)) return "epub";
  if (/\.pdf$/i.test(filename)) return "pdf";
  return null;
};

/** Lazily instantiates a Dedicated Web Worker for opening/extracting an EPUB or PDF. */
export type CreateExtractionWorker = () => Promise<CookbookExtractionWorker>;

async function createDefaultExtractionWorker(): Promise<CookbookExtractionWorker> {
  // A static import puts `new Worker(new URL(...))` and `pdfjs-dist` in the
  // SSR graph, which emits browser-only bundles into the Cloudflare Worker.
  if (import.meta.env.SSR) {
    throw new Error("Cookbook extraction runs only in the browser");
  }
  const { CookbookExtractionWorker } = await import("./cookbook-worker");
  return new CookbookExtractionWorker();
}

/**
 * A cookbook JSON file, in either shape that produces one.
 *
 * `food-cli cookbook extract --format json` and the run store write a bare
 * book tree; a full run result wraps that tree next to its report. Accepting
 * both means a file from either source can be dropped without the user having
 * to know which one they have.
 */
const cookbookJsonFile = z.union([
  z.object({
    cookbook: cookbookExtractionSchema,
    report: cookbookRunReportSchema.nullish(),
  }),
  cookbookExtractionSchema.transform((cookbook) => ({
    cookbook,
    report: null,
  })),
]);

function resolveBookExtractionTarget(
  source: string,
  currentBook: Book | undefined,
  openedOverride?: OpenedBookInfo,
) {
  return {
    sha256: openedOverride?.sha256 ?? currentBook?.sourceSha256,
    title:
      openedOverride?.outline.source.title.trim() ||
      currentBook?.outline?.title ||
      currentBook?.name ||
      deriveBookName(source),
    sectionCount:
      openedOverride?.outline.source.spine_docs ??
      currentBook?.outline?.spineDocs ??
      0,
    estimatedChunks: currentBook?.estimate?.chunks ?? null,
  };
}

function clearPreparingPhotosForSource(
  preparingPhotos: Set<string>,
  source: string,
): void {
  for (const key of preparingPhotos) {
    if (key.startsWith(`${source}\0`)) {
      preparingPhotos.delete(key);
    }
  }
}

function createThrottledRunProgressReporter(input: {
  runId: RunShortcode;
  isActive: () => boolean;
  report: (args: {
    runId: RunShortcode;
    phase: RunProgressPayload["phase"];
    label: string;
    unit: string;
    processed: RunProgressPayload["processed"];
    total: RunProgressPayload["total"];
    failures: number;
    detail?: string;
    finished: boolean;
  }) => Promise<unknown>;
}) {
  let lastReportedPhase: string | null = null;
  let lastReportedAt = 0;
  return (payload: RunProgressPayload, force = false) => {
    if (!input.isActive()) return;
    const now = Date.now();
    const phaseChanged = payload.phase !== lastReportedPhase;
    if (
      !force &&
      !phaseChanged &&
      !payload.finished &&
      now - lastReportedAt < 4_000
    ) {
      return;
    }
    lastReportedPhase = payload.phase;
    lastReportedAt = now;
    void input
      .report({
        runId: input.runId,
        phase: payload.phase,
        label: payload.label,
        unit: payload.unit,
        processed: payload.processed,
        total: payload.total,
        failures: payload.failures ?? 0,
        ...(payload.detail ? { detail: payload.detail } : {}),
        finished: payload.finished ?? false,
      })
      .catch(() => {
        // SILENT: Run progress reporting must never interrupt extraction.
      });
  };
}

export function CookbookImport({
  loadCookbookId,
  createExtractionWorker = createDefaultExtractionWorker,
}: {
  /** When set, re-open this cookbook's stored extraction for selective re-import. */
  loadCookbookId?: string;
  /** Factory for the Dedicated Web Worker that parses and extracts `.epub`/`.pdf` files. */
  createExtractionWorker?: CreateExtractionWorker;
}) {
  const queryClient = useQueryClient();
  const upsertCookbook = useMutation(recipe.upsertCookbook.mutationOptions());
  const startCookbookExtractionRun = useMutation(
    recipe.startCookbookExtractionRun.mutationOptions(),
  );
  const finishCookbookExtractionRun = useMutation({
    ...recipe.finishCookbookExtractionRun.mutationOptions(),
    retry: 2,
  });
  const reportCookbookRunProgress = useMutation(
    recipe.reportCookbookRunProgress.mutationOptions(),
  );
  const cookbookDecide = useMutation(recipe.cookbookDecide.mutationOptions());
  const cookbookExtractStructured = useMutation(
    recipe.cookbookExtractStructured.mutationOptions(),
  );
  const attachCookbookRecipePhoto = useMutation(
    recipe.attachCookbookRecipePhoto.mutationOptions(),
  );
  // Per-recipe outcome streamed back from `importCookbookStream`, keyed by the
  // tree item id so each card maps to its result. `start` is referentially
  // stable, so destructure it for the importBook callback's deps.
  const { start: startCookbookImport } = useBulkStream<
    CookbookImportItemResult,
    CookbookImportSummary
  >();
  const uploadImageMut = useMutation(imageUpload.uploadImage.mutationOptions());

  const [books, setBooks] = useState<Book[]>([]);
  const booksRef = useRef<Book[]>(books);
  booksRef.current = books;
  // One Dedicated Web Worker per opened EPUB or PDF cookbook. The worker owns
  // the decompressed archive / PDF pages and WASM handle off the main thread,
  // and is terminated explicitly on removal, re-open, or unmount.
  const extractionWorkersRef = useRef<Map<string, CookbookExtractionWorker>>(
    new Map(),
  );
  const pendingExtractionWorkers = useRef(
    new Map<string, CookbookExtractionWorker>(),
  );
  // Original File handles by source so cancelled/failed runs can re-open a
  // fresh worker handle without copying 300 MB into main-thread Uint8Array RAM.
  const sourceFilesRef = useRef<
    Map<string, { file: File; kind: "epub" | "pdf" }>
  >(new Map());
  // A recipe image path only has meaning inside its book archive. Cache by path
  // within each loaded book so shared archive art is read once off the worker
  // but never crosses books.
  const archiveImageBytesRef = useRef<
    Map<string, Map<string, WorkerImageData>>
  >(new Map());
  const preparingPhotosRef = useRef<Set<string>>(new Set());
  const previewUrlsRef = useRef<Map<string, Map<string, string>>>(new Map());
  const coverUrlsRef = useRef<Map<string, string>>(new Map());
  const bundleWorkersRef = useRef(new Map<string, CookbookBundleWorker>());
  const bundleUploadsRef = useRef(new Map<string, AbortController>());
  // Opening waits on the lazily loaded worker. Each open takes a fresh
  // generation; removal, unmount, or a newer open of the same source retires
  // it, so a late continuation leaves no live worker behind.
  const openGenerationRef = useRef(0);
  const currentOpensRef = useRef(new Map<string, number>());
  const activeExtractions = useRef(new Map<string, symbol>());
  const beginOpen = useCallback((source: string) => {
    const generation = ++openGenerationRef.current;
    currentOpensRef.current.set(source, generation);
    pendingExtractionWorkers.current.get(source)?.close();
    pendingExtractionWorkers.current.delete(source);
    return () => currentOpensRef.current.get(source) === generation;
  }, []);

  // Extraction (minutes of concurrent LLM calls) and import both live entirely in
  // this component's state — there's no server-side record to resume from. Warn
  // before an accidental tab close / navigation while either is in flight so those
  // minutes of work aren't silently lost. Removed the instant nothing is running.
  const busy = books.some(
    (b) =>
      b.extract.status === "extracting" ||
      b.importStage !== undefined ||
      b.importProgress !== undefined ||
      b.photoProgress !== undefined,
  );
  // `beforeunload` alone only catches a tab close or reload — an in-app click on
  // the nav rail is a router navigation, which never fires it, and used to drop
  // the run silently. The guard covers both and gives in-app navigation a real
  // dialog instead of the browser's unstyled prompt.
  const guard = useNavigationGuard(busy);

  // Mutate one book in place by source key; always produces a new array so React
  // re-renders, and a new Set/Map where those change (no in-place mutation).
  const updateBook = useCallback((source: string, patch: (b: Book) => Book) => {
    setBooks((prev) => prev.map((b) => (b.source === source ? patch(b) : b)));
  }, []);

  const setExtract = useCallback(
    (source: string, extract: ExtractPhase) =>
      updateBook(source, (b) => ({ ...b, extract })),
    [updateBook],
  );

  const discardBookResources = useCallback((source: string) => {
    currentOpensRef.current.delete(source);
    activeExtractions.current.delete(source);
    bundleUploadsRef.current.get(source)?.abort();
    bundleUploadsRef.current.delete(source);
    bundleWorkersRef.current.get(source)?.close();
    bundleWorkersRef.current.delete(source);
    pendingExtractionWorkers.current.get(source)?.close();
    pendingExtractionWorkers.current.delete(source);
    extractionWorkersRef.current.get(source)?.close();
    extractionWorkersRef.current.delete(source);
    sourceFilesRef.current.delete(source);
    for (const key of preparingPhotosRef.current) {
      if (key.startsWith(`${source}\0`)) preparingPhotosRef.current.delete(key);
    }
    const cover = coverUrlsRef.current.get(source);
    if (cover) URL.revokeObjectURL(cover);
    coverUrlsRef.current.delete(source);
    discardBookPhotoResources(
      archiveImageBytesRef.current,
      previewUrlsRef.current,
      source,
      URL.revokeObjectURL,
    );
  }, []);

  // Terminate every worker and revoke every object URL when the page goes away.
  useEffect(
    () => () => {
      const sources = new Set<string>([
        ...currentOpensRef.current.keys(),
        ...activeExtractions.current.keys(),
        ...bundleUploadsRef.current.keys(),
        ...bundleWorkersRef.current.keys(),
        ...pendingExtractionWorkers.current.keys(),
        ...extractionWorkersRef.current.keys(),
        ...sourceFilesRef.current.keys(),
        ...coverUrlsRef.current.keys(),
        ...archiveImageBytesRef.current.keys(),
        ...previewUrlsRef.current.keys(),
      ]);
      for (const source of sources) discardBookResources(source);
      preparingPhotosRef.current.clear();
    },
    [discardBookResources],
  );

  // Upload raw image bytes through the presigned-R2 flow (mirrors PendingImageUpload):
  // initiate → PUT to the presigned URL → return the new (PENDING) image id.
  const uploadImageBytes = useCallback(
    async (
      bytes: Uint8Array,
      mime: AllowedImageType,
      filename: string,
      signal?: AbortSignal,
    ): Promise<ImageShortcode> => {
      const init = await uploadImageMut.mutateAsync({
        filename,
        contentType: mime,
        size: bytes.byteLength,
        entityKind: "COOKBOOK",
      });
      // Copy into a fresh ArrayBuffer-backed buffer (a valid BodyInit, and sidesteps
      // the Uint8Array<ArrayBufferLike> vs ArrayBuffer lib-type mismatch).
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      try {
        await putPresignedObject(init.uploadUrl, buf, mime, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(
          `Storage error (${error instanceof PresignedUploadError ? error.status : "unknown"})`,
          { cause: error },
        );
      }
      return init.imageId;
    },
    [uploadImageMut],
  );

  // "Add from source": re-open a cookbook's stored tree as a ready Book so the
  // user can selectively re-import (no EPUB, no LLM). The cookbookId marks it so
  // importBook skips upsertCookbook; the card flags already-imported recipes.
  const sourceQueries = loadCookbookId
    ? [recipe.getCookbookSource.queryOptions({ cookbookId: loadCookbookId })]
    : [];
  const source = useQueries({
    queries: sourceQueries,
    combine: (results) => ({
      data: results[0]?.data,
      isError: results[0]?.isError ?? false,
      isFetching: results[0]?.isFetching ?? false,
      error: results[0]?.error ?? null,
      refetch: results[0]?.refetch,
    }),
  });
  const sourceData = source.data;
  const [seededId, setSeededId] = useState<string>();
  useEffect(() => {
    if (!sourceData || sourceData.id === seededId) return;
    const { id, name, cookbook, report } = sourceData;
    setBooks((prev) =>
      prev.some((b) => b.cookbookId === id)
        ? prev
        : [
            ...prev,
            {
              source: name,
              name,
              sourceSha256: cookbook.source.sha256,
              cookbookId: id,
              extraction: cookbook,
              report,
              bundleManifest: cookbookBundleManifestSchema.safeParse(
                cookbook.bundleManifest,
              ).data,
              selected: new Set<string>(),
              results: new Map<string, ImportResult>(),
              photos: new Map<string, PhotoResult>(),
              photoPreviewUrls: new Map<string, string>(),
              extract: { status: "ready" },
              expanded: true,
            },
          ],
    );
    setSeededId(id);
  }, [sourceData, seededId]);

  const setPhotoResult = useCallback(
    (source: string, id: string, result: PhotoResult) =>
      updateBook(source, (book) => ({
        ...book,
        photos: new Map(book.photos).set(id, result),
      })),
    [updateBook],
  );

  const clearBookPhotoPreviews = useCallback(
    (source: string) =>
      updateBook(source, (book) => ({
        ...book,
        photoPreviewUrls: new Map<string, string>(),
      })),
    [updateBook],
  );

  const setPhotoPreview = useCallback(
    (source: string, id: string, bytes: Uint8Array, mime: string) => {
      const byId = previewUrlsRef.current.get(source) ?? new Map();
      const previous = byId.get(id);
      if (previous) URL.revokeObjectURL(previous);
      const buffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buffer).set(bytes);
      const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
      byId.set(id, url);
      previewUrlsRef.current.set(source, byId);
      updateBook(source, (book) => ({
        ...book,
        photoPreviewUrls: new Map(book.photoPreviewUrls).set(id, url),
      }));
    },
    [updateBook],
  );

  const discardPhotoPreview = useCallback(
    (source: string, id: string) => {
      const previews = previewUrlsRef.current.get(source);
      const url = previews?.get(id);
      if (url) URL.revokeObjectURL(url);
      previews?.delete(id);
      updateBook(source, (book) => {
        const photoPreviewUrls = new Map(book.photoPreviewUrls);
        photoPreviewUrls.delete(id);
        return { ...book, photoPreviewUrls };
      });
    },
    [updateBook],
  );

  /**
   * Open (or re-open) one EPUB or PDF inside its Dedicated Web Worker: outline,
   * cover, and a cost estimate — all of it local and off the main thread. The
   * book then waits in `opened` until the user clicks Extract.
   *
   * Re-opening is also how a cancelled or failed run is retried: the crate will
   * not extract a cancelled book twice, so a fresh worker opens the kept `File`
   * handle without buffering raw bytes on the main thread.
   */
  const openBook = useCallback(
    async (
      source: string,
      file: File,
      kind: "epub" | "pdf",
      isCurrent = beginOpen(source),
    ): Promise<OpenedBookInfo | null> => {
      if (!isCurrent()) return null;
      if (!sourceFilesRef.current.has(source))
        sourceFilesRef.current.set(source, { file, kind });
      let worker: CookbookExtractionWorker | undefined;
      let opened: OpenedBookInfo;
      try {
        worker = await createExtractionWorker();
        if (!isCurrent()) {
          worker.close();
          return null;
        }
        pendingExtractionWorkers.current.set(source, worker);

        const opts = extractOptions(source);
        opened =
          kind === "pdf"
            ? await worker.openPdf(file, source, opts)
            : await worker.openEpub(file, source, opts);
        if (!isCurrent()) return null;
        extractionWorkersRef.current.get(source)?.close();
        extractionWorkersRef.current.set(source, worker);
        sourceFilesRef.current.set(source, { file, kind });
      } catch (error) {
        if (!isCurrent()) return null;
        setExtract(source, {
          status: "error",
          message: getErrorMessage(error),
          failedStage: "open",
        });
        return null;
      } finally {
        if (worker && pendingExtractionWorkers.current.get(source) === worker) {
          pendingExtractionWorkers.current.delete(source);
          if (extractionWorkersRef.current.get(source) !== worker)
            worker.close();
        }
      }

      const {
        outline,
        estimate: rawEstimate,
        sha256,
        cover: rawCover,
      } = opened;
      let cover: Book["cover"];
      let coverPreviewUrl: string | undefined;
      if (rawCover) {
        const copy = new Uint8Array(rawCover.bytes);
        cover = { bytes: copy, mime: rawCover.mime };
        const previousUrl = coverUrlsRef.current.get(source);
        if (previousUrl) URL.revokeObjectURL(previousUrl);
        coverPreviewUrl = URL.createObjectURL(
          new Blob([copy], { type: rawCover.mime }),
        );
        coverUrlsRef.current.set(source, coverPreviewUrl);
      }

      const estimate = rawEstimate ? toBookEstimate(rawEstimate) : undefined;

      updateBook(source, (b) => ({
        ...b,
        name: outline.source.title.trim() || b.name,
        sourceSha256: sha256,
        sourceKind: kind,
        outline: {
          title: outline.source.title,
          authors: [...outline.source.authors],
          chapters: outline.chapters.length,
          navRecipeTitles: outline.nav_recipe_titles,
          lines: outline.lines,
          spineDocs: outline.source.spine_docs,
        },
        cover,
        coverPreviewUrl,
        estimate,
        hasArchiveBytes: true,
        extract: { status: "opened" },
      }));
      return opened;
    },
    [beginOpen, createExtractionWorker, setExtract, updateBook],
  );

  const createExtractCallbacks = useCallback(
    (params: {
      runId: RunShortcode;
      sectionCount: number;
      estimatedChunks: number | null;
      liveState: ExtractLiveState;
      syncLive: () => void;
      reportProgress: (payload: RunProgressPayload, force?: boolean) => void;
    }): CookbookExtractCallbacks => {
      const {
        runId,
        sectionCount,
        estimatedChunks,
        liveState,
        syncLive,
        reportProgress,
      } = params;
      const triageFailures = { triage: 0, images: 0 };

      const runTriageStep = async <T,>(
        stage: "triage" | "images",
        phase: "triage" | "triage_images",
        label: string,
        unit: "sections" | "images",
        nextTotal: (state: typeof liveState.triage) => number,
        run: () => Promise<T>,
      ): Promise<T> => {
        const state = liveState[stage];
        liveState.startingRun = false;
        liveState.activeStage = stage;
        state.startedAtMs ??= Date.now();
        state.inFlight += 1;
        state.total = nextTotal(state);
        syncLive();
        reportProgress({
          phase,
          label,
          unit,
          processed: state.done,
          total: state.total || null,
          failures: triageFailures[stage],
        });
        let failed = false;
        try {
          return await run();
        } catch (error) {
          failed = true;
          triageFailures[stage] += 1;
          throw error;
        } finally {
          state.inFlight = Math.max(0, state.inFlight - 1);
          if (!failed) state.done += 1;
          state.updatedAtMs = Date.now();
          state.total = Math.max(
            state.total,
            state.done + triageFailures[stage],
          );
          syncLive();
          reportProgress({
            phase,
            label,
            unit,
            processed: state.done,
            total: state.total || null,
            failures: triageFailures[stage],
          });
        }
      };

      return {
        callStructured: async (req) => {
          if (liveState.activeStage === "triage") {
            liveState.startingRun = false;
            liveState.activeStage = "extract";
            syncLive();
            reportProgress(
              {
                phase: "extract",
                label: "Extracting recipes",
                unit: "chunks",
                processed: liveState.extractProgress?.done ?? 0,
                total: liveState.extractProgress?.total ?? estimatedChunks,
              },
              true,
            );
          }
          const response = await cookbookExtractStructured.mutateAsync({
            runId,
            model: req.model,
            system: req.system,
            user: req.user,
            toolName: req.tool_name,
            maxTokens: req.max_tokens,
            reasoning: req.reasoning,
          });
          return formatStructuredExtractResponse(response);
        },
        decide: async (req, image) => {
          if (req.kind === "triage_section") {
            return runTriageStep(
              "triage",
              "triage",
              "Triaging sections",
              "sections",
              (state) => Math.max(state.total, sectionCount, req.doc_index + 1),
              () =>
                cookbookDecide.mutateAsync({
                  kind: "triage_section",
                  runId,
                  doc_index: req.doc_index,
                  doc_path: req.doc_path,
                  first_line: req.first_line,
                  line_count: req.line_count,
                  char_count: req.char_count,
                  quantity_lines: req.quantity_lines,
                  has_yield: req.has_yield,
                  headings: req.headings,
                  preview: req.preview,
                }),
            );
          }
          if (req.kind === "triage_image") {
            return runTriageStep(
              "images",
              "triage_images",
              "Triaging images",
              "images",
              (state) => Math.max(state.total, state.done + state.inFlight),
              () => {
                const preparedImage =
                  image && triageImagePayload(image.bytes, image.mime);
                return cookbookDecide.mutateAsync({
                  kind: "triage_image",
                  runId,
                  path: req.path,
                  mime: req.mime,
                  alt: req.alt,
                  caption: req.caption,
                  item_title: req.item_title,
                  ...(preparedImage && preparedImage.bytes.byteLength > 0
                    ? {
                        imageBase64: encodeBase64(preparedImage.bytes),
                        imageMime: preparedImage.mime,
                      }
                    : {}),
                });
              },
            );
          }
          return cookbookDecide.mutateAsync({
            kind: "qa_chunk",
            runId,
            chunk_id: req.chunk_id,
            chunk_index: req.chunk_index,
            lines: req.lines,
            chars: req.chars,
            recipes: req.recipes,
            items: req.items,
            ingredient_lines: req.ingredient_lines,
            step_lines: req.step_lines,
            ignored_quantity_lines: req.ignored_quantity_lines,
            flags: req.flags,
            titles: req.titles,
          });
        },
        onProgress: (progress: Progress) => {
          applyExtractProgressUpdate(liveState, progress, reportProgress);
          syncLive();
        },
      };
    },
    [cookbookDecide, cookbookExtractStructured],
  );

  /**
   * Run one book end to end in its Dedicated Web Worker. Opens a standard
   * `file_import` Run up front, bridges structured extraction and decision RPCs
   * to the server, and closes the Run in `finally`.
   */
  const extractBook = useCallback(
    async (source: string, openedOverride?: OpenedBookInfo) => {
      const worker = extractionWorkersRef.current.get(source);
      const currentBook = booksRef.current.find((b) => b.source === source);
      const { sha256, title, sectionCount, estimatedChunks } =
        resolveBookExtractionTarget(source, currentBook, openedOverride);
      if (!worker || !sha256) {
        toast.error("Open the .epub or .pdf again to extract it.");
        return;
      }
      if (activeExtractions.current.has(source)) return;
      const token = Symbol();
      activeExtractions.current.set(source, token);
      const ownsExtraction = () =>
        activeExtractions.current.get(source) === token &&
        extractionWorkersRef.current.get(source) === worker;
      let live = true;
      const liveState = createInitialExtractLiveState(sectionCount);
      const syncLive = () => {
        if (!live || !ownsExtraction()) return;
        setExtract(source, {
          status: "extracting",
          live: snapshotExtractLiveState(liveState),
        });
      };

      syncLive();

      let runId: RunShortcode;
      try {
        const started = await startCookbookExtractionRun.mutateAsync({
          sourceLabel: source,
          title,
          sha256,
        });
        runId = started.runId;
        liveState.startingRun = false;
        const snap = snapshotExtractLiveState(liveState);
        if (ownsExtraction()) {
          updateBook(source, (b) => ({
            ...b,
            runId,
            extract: { status: "extracting", live: snap },
          }));
        }
      } catch (error) {
        if (ownsExtraction()) {
          setExtract(source, {
            status: "error",
            message: getErrorMessage(error),
            failedStage: "triage",
            live: snapshotExtractLiveState(liveState),
          });
        }
        if (activeExtractions.current.get(source) === token) {
          activeExtractions.current.delete(source);
        }
        return;
      }

      const reportProgress = createThrottledRunProgressReporter({
        runId,
        isActive: () => live && ownsExtraction(),
        report: (args) => reportCookbookRunProgress.mutateAsync(args),
      });

      const callbacks = createExtractCallbacks({
        runId,
        sectionCount,
        estimatedChunks,
        liveState,
        syncLive,
        reportProgress,
      });

      let runStatus: "completed" | "failed" = "failed";
      let runSummary: string | undefined;
      try {
        if (!ownsExtraction()) {
          runSummary = "Extraction source was closed.";
          return;
        }
        const result: Extraction = await worker.extract(
          extractOptions(source),
          callbacks,
        );
        const { cookbook, report } = asStoredExtraction(result);
        const recipes = flattenRecipes(cookbook);
        runStatus = "completed";
        runSummary = `Extracted ${recipes.length} recipes from ${title}`;
        live = false;
        if (!ownsExtraction()) return;

        discardBookPhotoResources(
          archiveImageBytesRef.current,
          previewUrlsRef.current,
          source,
          URL.revokeObjectURL,
        );
        clearPreparingPhotosForSource(preparingPhotosRef.current, source);
        const finalLive = snapshotExtractLiveState(liveState);
        updateBook(source, (b) => ({
          ...b,
          runId,
          extraction: cookbook,
          report,
          selected: new Set(recipes.map((entry) => entry.recipe.id)),
          // Per-recipe import and photo state belongs to the tree it was produced
          // against; a re-extraction produces a different one.
          ...resetReextractedBook(!!b.cookbookId),
          extract: { status: "ready", live: finalLive },
        }));
        if (recipes.length === 0) {
          toast.warning(`No recipes found in ${deriveBookName(source)}`);
        }
      } catch (error) {
        live = false;
        const message = getErrorMessage(error);
        runStatus = "failed";
        runSummary = message;
        if (!ownsExtraction()) return;
        if (message === "cancelled") {
          // Nothing went wrong, and the crate refuses to extract a cancelled
          // book a second time — so re-open a fresh handle from the kept File,
          // returning the card to its estimate with an Extract button.
          const saved = sourceFilesRef.current.get(source);
          if (saved) await openBook(source, saved.file, saved.kind);
          else {
            setExtract(source, {
              status: "error",
              message: "Cancelled",
              failedStage: liveState.activeStage,
              live: snapshotExtractLiveState(liveState),
            });
          }
          toast.message(`Cancelled ${deriveBookName(source)}`);
          return;
        }
        setExtract(source, {
          status: "error",
          message,
          failedStage: liveState.activeStage,
          live: snapshotExtractLiveState(liveState),
        });
        return;
      } finally {
        live = false;
        if (activeExtractions.current.get(source) === token) {
          activeExtractions.current.delete(source);
        }
        const finish = async () => {
          try {
            await finishCookbookExtractionRun.mutateAsync({
              runId,
              status: runStatus,
              summary: runSummary,
            });
          } catch (error) {
            toast.error(`Could not finish the extraction run for ${title}`, {
              description: (
                <div>
                  <CookbookRunPill runId={runId} />
                  <div>{getErrorMessage(error)}</div>
                </div>
              ),
              duration: Infinity,
              action: { label: "Retry", onClick: () => void finish() },
            });
          }
        };
        await finish();
      }
    },
    [
      createExtractCallbacks,
      finishCookbookExtractionRun,
      openBook,
      reportCookbookRunProgress,
      setExtract,
      startCookbookExtractionRun,
      updateBook,
    ],
  );

  // Add dropped/picked .epub or .pdf files as books and open each in its worker.
  // Extraction is NOT started here: it costs money, so it waits for Extract.
  const addCookbookFiles = useCallback(
    async (files: File[]) => {
      const entries = files.flatMap((file) => {
        const kind = cookbookFileKind(file.name);
        return kind ? [{ file, kind }] : [];
      });
      if (entries.length === 0) {
        toast.error("Drop one or more .epub or .pdf files");
        return;
      }
      const existingSources = new Set([
        ...booksRef.current.map((b) => b.source),
        ...currentOpensRef.current.keys(),
      ]);
      const newBooks: Book[] = [];
      const accepted: ((typeof entries)[number] & {
        isCurrent: () => boolean;
      })[] = [];
      for (const { file, kind } of entries) {
        if (!existingSources.has(file.name)) {
          existingSources.add(file.name);
          accepted.push({ file, kind, isCurrent: beginOpen(file.name) });
          newBooks.push({
            source: file.name,
            name: deriveBookName(file.name),
            sourceKind: kind,
            selected: new Set<string>(),
            results: new Map<string, ImportResult>(),
            photos: new Map<string, PhotoResult>(),
            photoPreviewUrls: new Map<string, string>(),
            extract: { status: "opening" },
            expanded: true,
          });
        }
      }
      if (newBooks.length) setBooks((prev) => [...prev, ...newBooks]);
      for (const { file, kind, isCurrent } of accepted) {
        await openBook(file.name, file, kind, isCurrent);
      }
    },
    [beginOpen, openBook],
  );

  // Re-open the book from its kept File handle and extract again — the retry
  // path for failed or flagged chunks. Re-extracting the whole book is
  // idempotent downstream (import upserts by (cookbook, name)), so a retry that
  // now reads the previously-failed chunks simply adds the recovered recipes.
  const retryExtraction = useCallback(
    async (source: string) => {
      const saved = sourceFilesRef.current.get(source);
      if (!saved) {
        toast.error(
          "Original file unavailable — re-drop the .epub or .pdf to retry.",
        );
        return;
      }
      const reopened = await openBook(source, saved.file, saved.kind);
      if (reopened) await extractBook(source, reopened);
    },
    [extractBook, openBook],
  );

  const cancelExtraction = useCallback(
    (source: string) => {
      extractionWorkersRef.current.get(source)?.close(new Error("cancelled"));
      bundleUploadsRef.current.get(source)?.abort();
      bundleWorkersRef.current.get(source)?.close();
      bundleWorkersRef.current.delete(source);
      updateBook(source, (book) => ({
        ...book,
        hasArchiveBytes: book.bundleManifest ? false : book.hasArchiveBytes,
      }));
    },
    [updateBook],
  );

  const loadBundle = useCallback(
    async (file: File, bindSource?: string) => {
      // A static import puts the `new Worker(new URL(...))` site in the SSR
      // graph, which emits the ~640 kB worker bundle into the Worker upload
      // where nothing can load it.
      if (import.meta.env.SSR)
        throw new Error("Cookbook bundles open only in the browser");
      const isCurrent = beginOpen(bindSource ?? "\0bundle-open");
      let worker: CookbookBundleWorker | undefined;
      try {
        const { CookbookBundleWorker } = await import("./bundle-worker");
        if (!isCurrent()) return;
        worker = new CookbookBundleWorker();
        const metadata = await worker.open(file);
        if (!isCurrent()) {
          worker.close();
          return;
        }
        const prior = bindSource
          ? booksRef.current.find((book) => book.source === bindSource)
          : booksRef.current.find(
              (book) =>
                book.extraction?.source.sha256 ===
                metadata.manifest.source_sha256,
            );
        if (
          bindSource &&
          (!prior ||
            prior.extraction?.source.sha256 !== metadata.manifest.source_sha256)
        )
          throw new Error(
            "This .cookbook belongs to a different source; choose the matching archive or add it as a separate book.",
          );
        const source =
          prior?.source ?? `bundle:${metadata.manifest.source_sha256}`;
        if (
          prior?.extract.status === "extracting" ||
          bundleUploadsRef.current.has(source)
        ) {
          throw new Error(
            "Finish the active cookbook work before opening its bundle.",
          );
        }
        const changedRun =
          prior != null && prior.report?.run_id !== metadata.report.run_id;
        if (changedRun) {
          discardBookPhotoResources(
            archiveImageBytesRef.current,
            previewUrlsRef.current,
            source,
            URL.revokeObjectURL,
          );
        }
        bundleWorkersRef.current.get(source)?.close();
        bundleWorkersRef.current.set(source, worker);
        const recipes = flattenRecipes(metadata.cookbook);
        setBooks((current) => {
          const existing = current.find((book) => book.source === source);
          const book: Book = {
            ...(existing ?? {
              source,
              name: metadata.cookbook.source.title || deriveBookName(file.name),
              selected: new Set(recipes.map((entry) => entry.recipe.id)),
              results: new Map(),
              photos: new Map(),
              photoPreviewUrls: new Map(),
              expanded: true,
            }),
            ...(changedRun
              ? {
                  ...resetReextractedBook(!!existing?.cookbookId),
                  selected: new Set(recipes.map((entry) => entry.recipe.id)),
                }
              : {}),
            extraction: metadata.cookbook,
            report: metadata.report,
            bundleManifest: metadata.manifest,
            hasArchiveBytes: true,
            extract: { status: "ready" },
            needsCookbookUpsert:
              !existing?.cookbookId ||
              existing.report?.run_id !== metadata.report.run_id,
          };
          return existing
            ? current.map((candidate) =>
                candidate.source === source ? book : candidate,
              )
            : [...current, book];
        });
        if (prior && !changedRun)
          toast.message(
            "Bundle ready; imported recipes and photos are preserved.",
          );
      } catch (error) {
        worker?.close();
        if (isCurrent())
          showErrorToast(error, "Could not open cookbook bundle");
      }
    },
    [beginOpen],
  );

  // Power-user path: a book tree exported by `food-cli cookbook extract`, or a
  // whole run result. No EPUB, so no photos and no re-extraction.
  const loadJson = useCallback(async (file: File) => {
    let data: unknown;
    try {
      data = JSON.parse(await file.text());
    } catch (error) {
      showErrorToast(error, "Could not parse JSON");
      return;
    }
    const parsed = cookbookJsonFile.safeParse(data);
    if (!parsed.success) {
      toast.error("Not a valid cookbook extraction");
      return;
    }
    const { cookbook, report } = parsed.data;
    const source = cookbook.source.label || file.name;
    const recipes = flattenRecipes(cookbook);
    setBooks((prev) =>
      prev.some((b) => b.source === source)
        ? prev
        : [
            ...prev,
            {
              source,
              name: cookbook.source.title || deriveBookName(source),
              sourceSha256: cookbook.source.sha256,
              extraction: cookbook,
              report: report ?? null,
              selected: new Set(recipes.map((entry) => entry.recipe.id)),
              results: new Map<string, ImportResult>(),
              photos: new Map<string, PhotoResult>(),
              photoPreviewUrls: new Map<string, string>(),
              extract: { status: "ready" },
              expanded: true,
            },
          ],
    );
  }, []);

  const recipeIndexes = useRef(
    new WeakMap<CookbookExtraction, ReadonlyMap<string, CookbookRecipe>>(),
  );
  const recipesOf = useCallback((book: Book) => {
    const extraction = book.extraction;
    if (!extraction) return new Map<string, CookbookRecipe>();
    const cached = recipeIndexes.current.get(extraction);
    if (cached) return cached;
    const index = new Map(
      flattenRecipes(extraction).map(({ recipe }) => [recipe.id, recipe]),
    );
    recipeIndexes.current.set(extraction, index);
    return index;
  }, []);

  const readArchiveImage = useCallback(
    async (source: string, path: string): Promise<WorkerImageData | null> => {
      const cached = archiveImageBytesRef.current.get(source)?.get(path);
      if (cached) return cached;
      const worker = extractionWorkersRef.current.get(source);
      if (!worker) return null;
      const extracted = await worker.readImage(path);
      if (!extracted) return null;
      // Verify the worker wasn't replaced or removed while awaiting.
      if (extractionWorkersRef.current.get(source) !== worker) return null;
      let byPath = archiveImageBytesRef.current.get(source);
      if (!byPath) {
        byPath = new Map();
        archiveImageBytesRef.current.set(source, byPath);
      }
      byPath.set(path, extracted);
      return extracted;
    },
    [],
  );

  const prepareSelectedPhotos = useCallback(
    async (book: Book, ids: readonly string[]) => {
      if (book.bundleManifest) return;
      const byId = recipesOf(book);
      const previews = previewUrlsRef.current.get(book.source);
      const targetIds = selectedPhotoItemIds(byId, ids).filter(
        (id) => !previews?.has(id),
      );
      if (targetIds.length === 0) return;

      const worker = extractionWorkersRef.current.get(book.source);
      const setPrepared = (id: string, result: PhotoResult) =>
        updateBook(book.source, (current) =>
          current.extraction === book.extraction &&
          current.selected.has(id) &&
          shouldPreparePhoto(current.photos.get(id))
            ? { ...current, photos: new Map(current.photos).set(id, result) }
            : current,
        );
      if (!worker) {
        for (const id of targetIds) {
          setPrepared(id, {
            status: "missing-bytes",
            message: "Choose the original EPUB or PDF to add this photo.",
          });
        }
        return;
      }

      const queued = targetIds.filter((id) => {
        const key = `${book.source}\0${id}`;
        if (preparingPhotosRef.current.has(key)) return false;
        preparingPhotosRef.current.add(key);
        return true;
      });
      if (queued.length === 0) return;

      await mapConcurrently(queued, 4, async (id) => {
        const key = `${book.source}\0${id}`;
        try {
          const photo = heroPhoto(byId.get(id));
          if (!photo) return;
          const data = await readArchiveImage(book.source, photo.path);
          if (extractionWorkersRef.current.get(book.source) !== worker) return;
          if (!data) {
            setPrepared(id, {
              status: "error",
              message: `The archive does not contain ${photo.path}.`,
            });
            return;
          }
          const latest = booksRef.current.find(
            (candidate) => candidate.source === book.source,
          );
          if (
            latest?.extraction !== book.extraction ||
            !latest?.selected.has(id)
          )
            return;
          const mime = isAllowedImageType(data.mime) ? data.mime : photo.mime;
          setPhotoPreview(book.source, id, data.bytes, mime);
          // Reconnecting an archive must preserve a prior failure's Retry
          // action, and an attached result stays terminal even if selection changes.
          setPrepared(id, { status: "ready" });
        } catch (error) {
          if (extractionWorkersRef.current.get(book.source) !== worker) return;
          setPrepared(id, {
            status: "error",
            message: getErrorMessage(error),
          });
        } finally {
          preparingPhotosRef.current.delete(key);
        }
      });
    },
    [readArchiveImage, recipesOf, setPhotoPreview, updateBook],
  );

  useEffect(() => {
    for (const book of books) {
      if (
        !book.hasArchiveBytes ||
        book.bundleManifest ||
        book.importStage !== undefined ||
        book.importProgress !== undefined ||
        book.photoProgress !== undefined
      )
        continue;
      const unprepared = selectedPhotoItemIds(recipesOf(book), [
        ...book.selected,
      ]).filter((id) => shouldPreparePhoto(book.photos.get(id)));
      if (unprepared.length) void prepareSelectedPhotos(book, unprepared);
    }
  }, [books, prepareSelectedPhotos, recipesOf]);

  // Re-attach the original EPUB, PDF, or .cookbook bundle to a book that was
  // loaded from stored source or JSON: the tree carries archive PATHS, and only
  // the original file has the bytes.
  const bindOriginalEpub = useCallback(
    async (source: string, file: File) => {
      if (/\.cookbook$/i.test(file.name)) {
        await loadBundle(file, source);
        return;
      }
      if (
        booksRef.current.find((book) => book.source === source)?.bundleManifest
      ) {
        toast.error("Choose the original .cookbook bundle for this book.");
        return;
      }
      const kind = cookbookFileKind(file.name);
      if (!kind) {
        toast.error("Choose the original .epub, .pdf, or .cookbook file");
        return;
      }
      const isCurrent = beginOpen(source);
      let worker: CookbookExtractionWorker | undefined;
      let opened: OpenedBookInfo;
      try {
        worker = await createExtractionWorker();
        if (!isCurrent()) {
          worker.close();
          return;
        }
        const opts = extractOptions(source);
        opened =
          kind === "pdf"
            ? await worker.openPdf(file, source, opts)
            : await worker.openEpub(file, source, opts);
        if (!isCurrent()) {
          worker.close();
          return;
        }
      } catch (error) {
        worker?.close();
        if (isCurrent()) {
          showErrorToast(error, `Could not read that ${kind.toUpperCase()}`);
        }
        return;
      }

      const existingBook = booksRef.current.find(
        (candidate) => candidate.source === source,
      );
      const expectedSha256 =
        existingBook?.extraction?.source.sha256 ?? existingBook?.sourceSha256;
      if (expectedSha256 && opened.sha256 !== expectedSha256) {
        worker.close();
        toast.error(
          "This file belongs to a different cookbook; choose the matching original .epub or .pdf.",
        );
        return;
      }

      extractionWorkersRef.current.get(source)?.close();
      extractionWorkersRef.current.set(source, worker);
      sourceFilesRef.current.set(source, { file, kind });
      for (const key of preparingPhotosRef.current) {
        if (key.startsWith(`${source}\0`)) {
          preparingPhotosRef.current.delete(key);
        }
      }
      discardBookPhotoResources(
        archiveImageBytesRef.current,
        previewUrlsRef.current,
        source,
        URL.revokeObjectURL,
      );
      clearBookPhotoPreviews(source);
      updateBook(source, (book) => ({
        ...book,
        sourceSha256: opened.sha256,
        sourceKind: kind,
        hasArchiveBytes: true,
      }));
      if (existingBook) {
        void prepareSelectedPhotos(existingBook, [...existingBook.selected]);
      }
      toast.message(`Original ${kind.toUpperCase()} ready for ${file.name}`);
    },
    [
      beginOpen,
      clearBookPhotoPreviews,
      createExtractionWorker,
      loadBundle,
      prepareSelectedPhotos,
      updateBook,
    ],
  );

  const attachPhoto = useCallback(
    async (
      book: Book,
      cookbookId: string,
      id: string,
      recipeId: string,
    ): Promise<boolean> => {
      const photos = recipePhotos(recipesOf(book).get(id));
      if (photos.length === 0) return true;

      const bundleWorker = book.bundleManifest
        ? bundleWorkersRef.current.get(book.source)
        : undefined;
      const extractionWorker = book.bundleManifest
        ? undefined
        : extractionWorkersRef.current.get(book.source);

      if (book.bundleManifest && !bundleWorker) {
        setPhotoResult(book.source, id, {
          status: "missing-bytes",
          message: "Choose the original .cookbook file to add this photo.",
        });
        return false;
      }
      if (!book.bundleManifest && !extractionWorker) {
        setPhotoResult(book.source, id, {
          status: "missing-bytes",
          message: "Choose the original EPUB or PDF to add this photo.",
        });
        return false;
      }

      setPhotoResult(book.source, id, { status: "pending" });
      const signal = bundleUploadsRef.current.get(book.source)?.signal;

      const stageOne = async (photo: ArchiveImageRef, isHero: boolean) => {
        signal?.throwIfAborted();
        const { bytes, mime, filename } = await readPhotoForUpload({
          book,
          id,
          photo,
          isHero,
          bundleWorker,
          readArchiveImage,
          setPhotoPreview,
        });
        const uploadId = await uploadImageBytes(bytes, mime, filename, signal);
        signal?.throwIfAborted();
        return { photo, uploadId };
      };

      const attachStaged = ({
        photo,
        uploadId,
      }: {
        photo: ArchiveImageRef;
        uploadId: ImageShortcode;
      }) => {
        signal?.throwIfAborted();
        return attachCookbookRecipePhoto.mutateAsync({
          cookbookId,
          recipeId,
          sourceRecipeId: id,
          photoPath: photo.path,
          uploadId,
        });
      };

      try {
        // Upload all of this recipe's photos to R2 in parallel first (pure
        // presigned object-storage PUTs), then attach the hero first so it
        // becomes the primary display image, followed by extras in parallel.
        const staged = await mapConcurrently(photos, 3, (photo, index) =>
          stageOne(photo, index === 0),
        );
        const [stagedHero, ...stagedRest] = staged;
        const heroResult = await attachStaged(stagedHero!);
        if (heroResult.photoUrl) {
          const heroUrl = heroResult.photoUrl;
          updateBook(book.source, (current) => ({
            ...current,
            photoPreviewUrls: new Map(current.photoPreviewUrls).set(
              id,
              heroUrl,
            ),
          }));
        }
        const cleanupWarning = await attachExtraStagedPhotos({
          stagedRest,
          attachStaged,
          signal,
          initialWarning: heroResult.cleanupWarning,
        });
        setPhotoResult(book.source, id, {
          status: heroResult.status,
          ...(cleanupWarning ? { cleanupWarning } : {}),
        });
        return true;
      } catch (error) {
        setPhotoResult(book.source, id, {
          status: "error",
          message: signal?.aborted
            ? "Photo upload cancelled"
            : getErrorMessage(error),
        });
        return false;
      }
    },
    [
      attachCookbookRecipePhoto,
      readArchiveImage,
      recipesOf,
      setPhotoPreview,
      setPhotoResult,
      updateBook,
      uploadImageBytes,
    ],
  );

  const retryPhoto = useCallback(
    async (source: string, id: string) => {
      const book = books.find((candidate) => candidate.source === source);
      const recipeResult = book?.results.get(id);
      if (!book?.cookbookId || recipeResult?.status !== "done") return;
      if (bundleUploadsRef.current.size) return;
      bundleUploadsRef.current.set(source, new AbortController());
      updateBook(source, (current) => ({
        ...current,
        photoProgress: advanceCountedProgress(startCountedProgress(1), {
          done: 0,
          total: 1,
          active: 1,
        }),
      }));
      try {
        await attachPhoto(book, book.cookbookId, id, recipeResult.id);
      } finally {
        bundleUploadsRef.current.delete(source);
        updateBook(source, (current) => ({
          ...current,
          photoProgress: undefined,
        }));
        void invalidateOperationTags(queryClient, ripple.recipe);
      }
    },
    [attachPhoto, books, queryClient, updateBook],
  );

  const stageCover = useCallback(
    async (
      book: Book,
      extraction: NonNullable<Book["extraction"]>,
      bookName: string,
      controller: AbortController,
    ) => {
      const source = book.source;
      let coverUploadId: ImageShortcode | undefined;
      let coverFailed = false;
      if (
        book.bundleManifest &&
        extraction.cover &&
        isAllowedImageType(extraction.cover.mime)
      ) {
        const worker = bundleWorkersRef.current.get(source);
        if (worker) {
          try {
            const bytes = await worker.readImage(extraction.cover.path);
            coverUploadId = await uploadImageBytes(
              bytes,
              extraction.cover.mime,
              `${bookName}-cover`,
              controller.signal,
            );
          } catch (error) {
            coverFailed = true;
            if (!controller.signal.aborted)
              showErrorToast(
                error,
                "Cover upload failed; retry the import to add it",
              );
          }
        } else coverFailed = true;
      }
      if (!coverUploadId && book.cover && isAllowedImageType(book.cover.mime)) {
        try {
          coverUploadId = await uploadImageBytes(
            book.cover.bytes,
            book.cover.mime,
            `${bookName}-cover.${book.cover.mime.split("/")[1] ?? "jpg"}`,
            controller.signal,
          );
        } catch (error) {
          coverFailed = true;
          if (!controller.signal.aborted)
            showErrorToast(error, "Cover upload failed");
        }
      }
      return { coverUploadId, coverFailed };
    },
    [uploadImageBytes],
  );

  /**
   * Import one book's selected recipes.
   *
   * First persist the Cookbook row — it stores the WHOLE tree, not just the
   * selection, so "add from source" and reprocess work later, and it is the FK
   * target for everything that follows. Then stream the selected item ids in
   * dependency order, so a sub-recipe is committed before the recipe that
   * references it and the link resolves on the first insert.
   */
  const importBook = useCallback(
    async (source: string) => {
      const book = books.find((b) => b.source === source);
      if (!book?.extraction) return;
      const extraction = book.extraction;
      const bookName = book.name.trim();
      if (!bookName) {
        toast.error("Book name is required");
        return;
      }
      const orderedIds = topoOrder(extraction, [...book.selected]);
      if (orderedIds.length === 0) return;
      if (bundleUploadsRef.current.size) return;
      const controller = new AbortController();
      const photoTasks: Promise<void>[] = [];
      bundleUploadsRef.current.set(source, controller);
      updateBook(source, (current) => ({
        ...current,
        importStage: "saving",
        importProgress: startCountedProgress(orderedIds.length),
      }));
      try {
        // Resolve the cookbook id. When re-opened from stored source the cookbook
        // already exists — use its id and skip the upsert (don't rewrite the tree
        // or the cover). Otherwise persist it now, cover included (best-effort).
        let cookbookId: string;
        if (book.cookbookId && !book.needsCookbookUpsert) {
          cookbookId = book.cookbookId;
        } else {
          const { coverUploadId, coverFailed } = await stageCover(
            book,
            extraction,
            bookName,
            controller,
          );
          try {
            if (controller.signal.aborted) return;
            const cookbookInput: Parameters<
              typeof upsertCookbook.mutateAsync
            >[0] = {
              name: bookName,
              rawJson: extraction,
              report: book.report ?? null,
              author: extraction.source.authors,
              subjects: extraction.source.subjects,
              sourceLabel: source,
              coverUploadId,
              bundleManifest: book.bundleManifest,
              cookbookId: book.targetCookbookId
                ? cookbookShortcode.parse(book.targetCookbookId)
                : undefined,
            };
            // Transient — the server resolves it to a Product and stores only the
            // link. Omitted, not nulled, when the EPUB declares no ISBN.
            const isbn = wasm.isbn_from_epub_identifiers(
              extraction.source.identifiers,
            );
            if (isbn) cookbookInput.isbn = isbn;
            const cookbook = await upsertCookbook.mutateAsync(cookbookInput);
            cookbookId = cookbook.id;
            updateBook(source, (current) => ({
              ...current,
              cookbookId,
              name: cookbook.name ?? current.name,
              needsCookbookUpsert: coverFailed,
              cover: coverFailed ? current.cover : undefined,
            }));
          } catch (error) {
            showErrorToast(error, "Couldn't save cookbook");
            return;
          }
        }

        const photoCandidateIds = new Set(
          book.hasArchiveBytes
            ? selectedPhotoItemIds(recipesOf(book), orderedIds)
            : [],
        );
        // Optimistically mark every selected recipe importing in ONE state
        // update instead of one per recipe, and seed the import progress meter.
        updateBook(source, (b) => {
          const results = new Map(b.results);
          for (const id of orderedIds) results.set(id, { status: "importing" });
          return {
            ...b,
            importStage: "importing",
            importProgress: advanceCountedProgress(
              startCountedProgress(orderedIds.length),
              {
                done: 0,
                total: orderedIds.length,
                active: Math.min(4, orderedIds.length),
              },
            ),
            results,
          };
        });

        // Pipeline photo uploads WITH recipe persistence: as soon as a recipe
        // commits over the stream, immediately enqueue its R2 PUTs + attach
        // calls into a bounded pool so network/storage upload latency overlaps
        // with recipe DB writes without overloading Postgres.
        const photoLimiter = createConcurrencyLimiter(5);
        let photoExpectedTotal = photoCandidateIds.size;
        let photoDone = 0;
        let photoFailed = 0;
        let photoActive = 0;
        let importFailed = 0;

        const syncPhotoProgress = () => {
          if (bundleUploadsRef.current.get(source) !== controller) return;
          if (photoExpectedTotal <= 0 && photoActive === 0 && photoDone === 0) {
            return;
          }
          const total = Math.max(photoExpectedTotal, photoDone + photoActive);
          updateBook(source, (current) => ({
            ...current,
            photoProgress: advanceCountedProgress(current.photoProgress, {
              done: photoDone,
              total,
              active: photoActive,
              failed: photoFailed,
            }),
          }));
        };

        const enqueueRecipePhoto = (
          sourceRecipeId: string,
          recipeId: string,
        ) => {
          if (
            controller.signal.aborted ||
            !photoCandidateIds.has(sourceRecipeId)
          ) {
            return;
          }
          syncPhotoProgress();
          const task = photoLimiter
            .run(async () => {
              photoActive += 1;
              syncPhotoProgress();
              try {
                const ok = await attachPhoto(
                  book,
                  cookbookId,
                  sourceRecipeId,
                  recipeId,
                );
                if (!ok) photoFailed += 1;
              } catch (error) {
                if (!controller.signal.aborted) {
                  photoFailed += 1;
                  setPhotoResult(source, sourceRecipeId, {
                    status: "error",
                    message: getErrorMessage(error),
                  });
                }
              } finally {
                photoActive = Math.max(0, photoActive - 1);
                photoDone += 1;
                syncPhotoProgress();
              }
            }, controller.signal)
            .catch(() => {
              // SILENT: abort rejections are expected on cancellation.
            });
          photoTasks.push(task);
        };

        await startCookbookImport(
          (signal) =>
            recipeStreams.importCookbookStream.open(
              { cookbookId, recipeIds: orderedIds },
              { signal },
            ),
          {
            signal: controller.signal,
            onItem: (item) => {
              if (
                (!item.ok || item.hasImage) &&
                photoCandidateIds.has(item.sourceRecipeId)
              ) {
                photoExpectedTotal = Math.max(0, photoExpectedTotal - 1);
                syncPhotoProgress();
              }
              if (!item.ok) {
                importFailed += 1;
              } else if (item.hasImage) {
                setPhotoResult(source, item.sourceRecipeId, {
                  status: "skipped-existing",
                });
              } else {
                enqueueRecipePhoto(item.sourceRecipeId, item.id);
              }
              updateBook(source, (b) => ({
                ...b,
                results: new Map(b.results).set(
                  item.sourceRecipeId,
                  item.ok
                    ? { status: "done", id: item.id }
                    : { status: "error", message: item.error },
                ),
              }));
            },
            onProgress: (done, total) =>
              updateBook(source, (b) => ({
                ...b,
                importProgress: advanceCountedProgress(b.importProgress, {
                  done,
                  total,
                  active: Math.min(4, Math.max(0, total - done)),
                  failed: importFailed,
                }),
              })),
            successToast: (r) => `Imported ${r.succeeded} from ${bookName}`,
          },
        );
        if (!controller.signal.aborted && photoTasks.length > 0) {
          updateBook(source, (current) => ({
            ...current,
            importStage: "photos",
            importProgress: undefined,
          }));
        }
      } finally {
        await Promise.allSettled(photoTasks);
        if (bundleUploadsRef.current.get(source) === controller) {
          bundleUploadsRef.current.delete(source);
          updateBook(source, (current) => {
            const results = new Map(current.results);
            for (const [id, result] of results)
              if (result.status === "importing")
                results.set(id, {
                  status: "error",
                  message: controller.signal.aborted
                    ? "Import cancelled; saved recipes are preserved. Import again to continue."
                    : "Recipe import did not complete; import again to retry.",
                });
            return {
              ...current,
              importStage: undefined,
              importProgress: undefined,
              photoProgress: undefined,
              results,
            };
          });
        }
        void invalidateOperationTags(queryClient, ripple.recipe);
      }
    },
    [
      attachPhoto,
      books,
      queryClient,
      recipesOf,
      setPhotoResult,
      startCookbookImport,
      updateBook,
      upsertCookbook,
      stageCover,
    ],
  );

  const toggleRecipe = useCallback(
    (source: string, id: string) => {
      const book = books.find((candidate) => candidate.source === source);
      if (!book?.extraction) return;
      const selected = new Set(book.selected);
      if (selected.has(id)) {
        selected.delete(id);
        discardPhotoPreview(source, id);
      } else {
        // Selecting cascades to the recipes this one uses as ingredients or is a
        // variation of, transitively, so their sub-recipe links resolve on import.
        addWithDependencies(book.extraction, selected, id);
        if (book.hasArchiveBytes) {
          void prepareSelectedPhotos(
            book,
            [...selected].filter((itemId) => !book.selected.has(itemId)),
          );
        }
      }
      updateBook(source, (current) => ({ ...current, selected }));
    },
    [books, discardPhotoPreview, prepareSelectedPhotos, updateBook],
  );

  const toggleAll = useCallback(
    (source: string) => {
      const book = books.find((candidate) => candidate.source === source);
      if (!book?.extraction) return;
      const all = flattenRecipes(book.extraction).map(
        (entry) => entry.recipe.id,
      );
      const selectingAll = book.selected.size !== all.length;
      const selected = selectingAll ? new Set(all) : new Set<string>();
      if (selectingAll && book.hasArchiveBytes) {
        void prepareSelectedPhotos(book, [...selected]);
      }
      if (selectingAll) {
        updateBook(source, (current) => ({ ...current, selected }));
      } else {
        const previews = previewUrlsRef.current.get(source);
        if (previews) {
          for (const url of previews.values()) URL.revokeObjectURL(url);
          previewUrlsRef.current.delete(source);
        }
        updateBook(source, (current) => ({
          ...current,
          selected,
          photoPreviewUrls: new Map(),
        }));
      }
    },
    [books, prepareSelectedPhotos, updateBook],
  );

  const handlers = {
    rename: (source: string, name: string) =>
      updateBook(source, (b) => ({ ...b, name })),
    target: (source: string, targetCookbookId: string) =>
      updateBook(source, (book) => ({
        ...book,
        targetCookbookId,
        needsCookbookUpsert: true,
      })),
    toggleRecipe,
    toggleAll,
    toggleExpanded: (source: string) =>
      updateBook(source, (b) => ({ ...b, expanded: !b.expanded })),
    remove: (source: string) => {
      discardBookResources(source);
      setBooks((prev) => prev.filter((b) => b.source !== source));
    },
    import: importBook,
    extract: (source: string) => void extractBook(source),
    cancel: cancelExtraction,
    retryExtraction,
    retryPhoto,
    bindOriginalEpub,
  };

  return (
    <Stack>
      <Description className="max-w-prose">
        Drag <code className="rounded bg-well px-1 py-1 text-xs">.epub</code> or{" "}
        <code className="rounded bg-well px-1 py-1 text-xs">.pdf</code>{" "}
        cookbooks here to extract, or choose a .cookbook bundle that is already
        extracted. Review the recipes, then import.
      </Description>

      {source.isError && source.error && (
        <InlineLoadFailure
          title="stored cookbook"
          error={source.error}
          isRetrying={source.isFetching}
          onRetry={() => void source.refetch?.()}
        />
      )}

      {busy && (
        <Panel
          tone="warning"
          className="text-xs"
          render={<Row align="center" gap="xs" />}
        >
          <WarningIcon className="size-4 shrink-0" />
          Keep this page open — extraction and import run here, not in the
          background. Leaving now loses in-progress work.
        </Panel>
      )}

      <CookbookDropzone
        onCookbookFiles={(files) => void addCookbookFiles(files)}
        onJsonFile={(file) => void loadJson(file)}
        onBundleFile={(file) => void loadBundle(file)}
      />

      {books.map((book) => (
        <BookGroupCard
          key={book.source}
          book={book}
          handlers={handlers}
          importing={busy}
        />
      ))}

      <ConfirmDialog
        irreversible
        title="Leave and lose this run?"
        description="Extraction and import run on this page, not in the background. Navigating away now discards the recipes extracted so far — there is no server-side record to resume from."
        action="Leave and discard"
        cancel="Stay on this page"
        open={guard.held}
        onOpenChange={(open) => {
          if (!open) guard.stay();
        }}
        onConfirm={guard.leave}
        onCancel={guard.stay}
      />
    </Stack>
  );
}
