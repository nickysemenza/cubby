import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import { imageDimensionsFromData } from "image-dimensions";

import { createAppError } from "~/server/errors/app-error";
import { wasm } from "~/server/wasm";

const log = createLogger("image-integrity");

const dimensionMimeType = (dimensionType: string): string | undefined => {
  switch (dimensionType) {
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "heic":
      return "image/heic";
    default:
      return undefined;
  }
};

const hasBytes = (bytes: Uint8Array, signature: readonly number[]): boolean =>
  signature.every((value, index) => bytes[index] === value);

const asciiAt = (bytes: Uint8Array, start: number, length: number): string =>
  new TextDecoder().decode(bytes.slice(start, start + length));

const isoBaseMediaContentType = (bytes: Uint8Array): string | undefined => {
  if (bytes.length < 12 || asciiAt(bytes, 4, 4) !== "ftyp") return undefined;
  const brand = asciiAt(bytes, 8, 4).toLowerCase();
  if (
    ["avif", "avis", "avio"].includes(brand) ||
    imageDimensionsFromData(bytes)?.type === "avif"
  ) {
    return "image/avif";
  }
  if (["heic", "heix", "hevc", "heim", "heis"].includes(brand)) {
    return "image/heic";
  }
  return ["mif1", "msf1"].includes(brand) ? "image/heif" : undefined;
};

const signatureContentType = (bytes: Uint8Array): string | undefined => {
  if (bytes.length >= 8 && hasBytes(bytes, [0x89, 0x50, 0x4e, 0x47])) {
    return "image/png";
  }
  if (bytes.length >= 3 && hasBytes(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  const header = asciiAt(bytes, 0, 6);
  if (bytes.length >= 6 && (header === "GIF87a" || header === "GIF89a")) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === "RIFF" &&
    asciiAt(bytes, 8, 4) === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 5 && asciiAt(bytes, 0, 5) === "%PDF-") {
    return PDF_CONTENT_TYPE;
  }
  return isoBaseMediaContentType(bytes);
};

/** The Rust probe copies its input into WASM; matches `MAX_PROBE_SOURCE`. */
const MAX_RENDER_PROBE_BYTES = 16 * 1024 * 1024;

/**
 * `verified`: every pixel row decoded with a visible pixel. `unverified`: only
 * headers were read (WebP, AVIF, HEIC, or past the Worker decode budget).
 * `failed`: the bytes cannot deliver their pixels, or every pixel is fully
 * transparent.
 */
export type InspectedImageFile = {
  contentType: string;
  width: number | null;
  height: number | null;
  detectedContentType: string;
  sha256: string;
  renderStatus: "verified" | "unverified" | "failed";
  storageStatus: "available";
  verifiedAt: Date;
};

export type ImageFileExamination = {
  file: InspectedImageFile;
  /** Why the bytes do not render, when `file.renderStatus` is `failed`. */
  renderFailure: string | null;
};

const probeRender = (
  bytes: Uint8Array,
): {
  renderStatus: InspectedImageFile["renderStatus"];
  failure: string | null;
} => {
  if (bytes.length > MAX_RENDER_PROBE_BYTES)
    return { renderStatus: "unverified", failure: null };
  try {
    const verdict = wasm.probe_image_render(bytes);
    return {
      renderStatus: verdict === "decoded" ? "verified" : "unverified",
      failure: null,
    };
  } catch (error) {
    // Rust Result::Err(String) is a JS string: the bytes do not render. A trap
    // or host failure says nothing about the file.
    if (typeof error === "string")
      return { renderStatus: "failed", failure: error };
    log.warn("render-probe-unavailable", { error });
    return { renderStatus: "unverified", failure: null };
  }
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
  const signature = signatureContentType(bytes);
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
  const dimensions = imageDimensionsFromData(bytes);
  const detectedContentType = dimensions
    ? (dimensionMimeType(dimensions.type) ?? signature)
    : signature;
  if (!dimensions)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Image dimensions could not be read",
    );
  const render = probeRender(bytes);
  return {
    file: {
      contentType,
      width: dimensions.width,
      height: dimensions.height,
      detectedContentType,
      sha256: await sha256Hex(bytes),
      renderStatus: render.renderStatus,
      storageStatus: "available",
      verifiedAt: new Date(),
    },
    renderFailure: render.failure,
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
