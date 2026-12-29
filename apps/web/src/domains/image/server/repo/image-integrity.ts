import {
  PDF_CONTENT_TYPE,
  type ImageRenderStatus,
  type ImageStorageStatus,
} from "@cubby/schemas/image";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { createAppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";
import { mediaWasm } from "~/server/wasm-media";

const log = createLogger("image-integrity");

/** The Rust probe copies its input into WASM; matches `MAX_PROBE_SOURCE`. */
const MAX_RENDER_PROBE_BYTES = 16 * 1024 * 1024;
/** Header/dimension inspection never needs more than 4 MiB copied into WASM. */
const MAX_HEADER_INSPECT_BYTES = 4 * 1024 * 1024;

/**
 * `verified`: every pixel row decoded with a visible pixel. `unverified`: only
 * headers were read (AVIF, HEIC, or past the Worker decode budget).
 * `failed`: the bytes cannot deliver their pixels, or every pixel is fully
 * transparent.
 */
export type InspectedImageFile = {
  contentType: string;
  width: number | null;
  height: number | null;
  detectedContentType: string;
  sha256: string;
  renderStatus: ImageRenderStatus;
  storageStatus: Extract<ImageStorageStatus, "available">;
  verifiedAt: Date;
};

export type ImageFileExamination = {
  file: InspectedImageFile;
  /** Why the bytes do not render, when `file.renderStatus` is `failed`. */
  renderFailure: string | null;
};

/**
 * Identify and rasterize stored bytes without refusing unrenderable ones, so
 * re-verification can record `failed` against a file already attached.
 */
export const examineImageFile = async (
  bytes: Uint8Array,
  declaredContentType: string,
): Promise<ImageFileExamination> => {
  const declaredType = declaredContentType
    .toLowerCase()
    .split(";", 1)[0]!
    .trim();

  const probeRender = bytes.length <= MAX_RENDER_PROBE_BYTES;
  const headerSlice =
    bytes.length > MAX_HEADER_INSPECT_BYTES
      ? bytes.subarray(0, MAX_HEADER_INSPECT_BYTES)
      : bytes;
  let inspected;
  let probeUnavailable = false;
  if (probeRender) {
    try {
      inspected = mediaWasm.inspect_image_bytes(bytes, {
        declared_content_type: declaredType,
        read_dimensions: true,
        probe_render: true,
        extract_metadata: false,
        check_blank_capture: false,
      });
    } catch (error) {
      // A WASM trap or OOM during pixel rasterization says nothing about the
      // file itself: retry header-only inspection and mark `unverified` so
      // attach and re-verification preserve prior failure semantics.
      log.warn("render-probe-unavailable", { error });
      probeUnavailable = true;
    }
  }
  if (!inspected) {
    try {
      inspected = mediaWasm.inspect_image_bytes(headerSlice, {
        declared_content_type: declaredType,
        read_dimensions: true,
        probe_render: false,
        extract_metadata: false,
        check_blank_capture: false,
      });
    } catch (error) {
      log.warn("image-inspect-unavailable", { error });
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "Image inspection could not read file bytes",
      );
    }
  }

  const signature = inspected.signature_content_type;
  if (!signature)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "File bytes do not match a supported image or PDF format",
    );

  // A generic transport label supplies no format claim; only supported bytes
  // can resolve it. Specific labels still have to agree with those bytes.
  const contentType =
    declaredType === "application/octet-stream" ? signature : declaredType;
  const compatible =
    signature === contentType ||
    ((signature === "image/heic" || signature === "image/heif") &&
      (contentType === "image/heic" || contentType === "image/heif"));
  if (!compatible)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Declared content type ${contentType} conflicts with file bytes (${signature})`,
    );

  if (signature === PDF_CONTENT_TYPE) {
    // Documents are never drawn as images; their status is the signature.
    return {
      file: {
        contentType,
        width: null,
        height: null,
        detectedContentType: signature,
        sha256: await sha256Hex(bytes),
        renderStatus: "verified",
        storageStatus: "available",
        verifiedAt: new Date(),
      },
      renderFailure: null,
    };
  }

  if (inspected.width == null || inspected.height == null)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Image dimensions could not be read",
    );

  const detectedContentType = inspected.detected_content_type ?? signature;
  const renderStatus: InspectedImageFile["renderStatus"] =
    !probeRender || probeUnavailable
      ? "unverified"
      : inspected.render_status === "decoded"
        ? "verified"
        : inspected.render_status === "failed"
          ? "failed"
          : "unverified";

  return {
    file: {
      contentType,
      width: inspected.width,
      height: inspected.height,
      detectedContentType,
      sha256: await sha256Hex(bytes),
      renderStatus,
      storageStatus: "available",
      verifiedAt: new Date(),
    },
    renderFailure:
      renderStatus === "failed" ? (inspected.render_failure ?? null) : null,
  };
};

/**
 * The boundary for bytes about to become (or replace) a stored file: refuses
 * unrenderable images before any storage write or slot replacement.
 */
export const inspectImageFile = async (
  bytes: Uint8Array,
  declaredContentType: string,
): Promise<InspectedImageFile> => {
  const { file, renderFailure } = await examineImageFile(
    bytes,
    declaredContentType,
  );
  if (renderFailure !== null)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Image bytes do not render: ${renderFailure}`,
    );
  return file;
};

export const filenameForContentType = (
  filename: string,
  contentType: string,
): string => {
  const extension =
    contentType === PDF_CONTENT_TYPE
      ? "pdf"
      : contentType === "image/jpeg"
        ? "jpg"
        : (contentType.split("/")[1] ?? "bin");
  const base = filename.trim().replace(/\.[^.]*$/, "") || "attachment";
  return `${base}.${extension}`;
};
