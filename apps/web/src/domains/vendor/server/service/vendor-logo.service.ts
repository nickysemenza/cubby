import type { ActorContext } from "@cubby/schemas/context";
import type { VendorRawOut as RawVendorOut } from "@cubby/schemas/entity-contracts/vendor";
import type { VendorId, VendorShortcode } from "@cubby/schemas/identifiers";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
} from "@cubby/schemas/image";

import {
  filenameForContentType,
  type InspectedImageFile,
  inspectImageFile,
} from "~/domains/image/server/repo/image-integrity";
import {
  readVendor,
  readVendorById,
  replaceVendorLogo,
} from "~/domains/vendor/server/repo/vendor";
import {
  deleteS3Object,
  generateImageKey,
  uploadToS3,
} from "~/server/clients/s3";
import { deleteStoredObjects } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import {
  assertResponseContentType,
  fetchExternalResponse,
  readResponseWithLimit,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import { fetchWebResource } from "~/server/generic/web-fetch/service/gateway";
import { createLogger } from "~/server/observability/log";

const log = createLogger("vendor-logo");

type LogoCandidate = {
  bytes: Buffer;
  inspected: InspectedImageFile;
};

type VendorLogoReplacementInput = Parameters<typeof replaceVendorLogo>[1];

interface VendorLogoCandidatePorts {
  fetchResponse: typeof fetchExternalResponse;
  inspect: typeof inspectImageFile;
  /** Icon URLs the homepage HTML declares; absent skips HTML discovery. */
  discoverIcons?: (origin: string) => Promise<string[]>;
}

const ICON_LINK = /<link(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>/giu;
const LINK_ATTRIBUTE =
  /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu;
const MAX_HTML_ICONS = 2;

/** The icon hrefs a page's `<link rel>` tags declare, largest-looking first. */
export function htmlIconHrefs(html: string, base: string): string[] {
  const icons: { href: string; rank: number }[] = [];
  for (const [, attributes = ""] of html.matchAll(ICON_LINK)) {
    const values = new Map<string, string>();
    for (const [
      ,
      name = "",
      doubleQuoted,
      singleQuoted,
      unquoted,
    ] of attributes.matchAll(LINK_ATTRIBUTE)) {
      const key = name.toLowerCase();
      if (!values.has(key))
        values.set(key, doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    }
    const relations = values.get("rel")?.toLowerCase().split(/\s+/u) ?? [];
    const apple =
      relations.includes("apple-touch-icon") ||
      relations.includes("apple-touch-icon-precomposed");
    const href = values.get("href")?.trim();
    if (!href || (!apple && !relations.includes("icon"))) continue;
    const size = Number.parseInt(values.get("sizes")?.trim() ?? "0", 10) || 0;
    try {
      icons.push({
        href: new URL(href.replaceAll("&amp;", "&"), base).toString(),
        rank: (apple ? 1_000 : 0) + size,
      });
    } catch {
      // SILENT: a malformed href is not a candidate.
    }
  }
  return [
    ...new Set(icons.sort((a, b) => b.rank - a.rank).map((icon) => icon.href)),
  ];
}

/** Homepage icon discovery through the web-fetch gateway (direct tier only). */
async function discoverHtmlIcons(origin: string): Promise<string[]> {
  const result = await fetchWebResource({
    url: origin,
    caller: "vendor_logo",
    tier: "direct_http",
    contentTypes: ["text/html", "application/xhtml+xml"],
    accept: () => ({ accepted: true }),
  });
  const page = result.document;
  return page?.format === "html" ? htmlIconHrefs(page.body, page.finalUrl) : [];
}

export interface VendorLogoWriteOptions<TDatabase = Database> {
  /** Run inside the logo write transaction before inserting or attaching the image. */
  beforeWrite?: (tx: TDatabase) => Promise<void>;
  /** Skip replacing the logo when the Vendor already has one by write time. */
  skipIfPresent?: boolean;
}

interface VendorLogoPorts<
  TDatabase,
  TActor,
  TOutput,
  TEntityId,
> extends VendorLogoCandidatePorts {
  deleteDetachedObjects: typeof deleteStoredObjects;
  deleteUploadedObject: typeof deleteS3Object;
  filenameForContentType: typeof filenameForContentType;
  generateImageKey: typeof generateImageKey;
  getVendor: (
    database: TDatabase,
    id: VendorShortcode,
  ) => Promise<{ website: string | null } | null>;
  readVendorById: (
    database: TDatabase,
    entityId: TEntityId,
  ) => Promise<TOutput>;
  replaceVendorLogo: (
    database: TDatabase,
    input: VendorLogoReplacementInput,
    actor: TActor,
    storage: Omit<Parameters<typeof replaceVendorLogo>[3], "beforeWrite"> & {
      beforeWrite?: (tx: TDatabase) => Promise<void>;
    },
  ) => Promise<TEntityId>;
  upload: typeof uploadToS3;
}

export interface NormalizedVendorWebsite {
  hostname: string;
  origin: string;
}

/** Normalize free-text website input into a safe public origin and hostname. */
export function normalizeVendorWebsite(
  website: string,
): NormalizedVendorWebsite {
  const raw = website.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)
    ? raw
    : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = validateExternalHttpUrl(withScheme);
  } catch (error) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Record a valid public vendor website before fetching its logo.",
      error,
    );
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^www\./u, "");
  if (!hostname.includes(".")) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Record a valid public vendor website before fetching its logo.",
    );
  }
  return { origin: parsed.origin, hostname };
}

async function readCandidate(
  url: string,
  ports: VendorLogoCandidatePorts,
): Promise<LogoCandidate | null> {
  try {
    const response = await ports.fetchResponse(url);
    if (!response.ok) return null;
    const contentType = assertResponseContentType(
      response,
      ALLOWED_IMAGE_TYPES,
    );
    const bytes = Buffer.from(
      await readResponseWithLimit(response, MAX_IMAGE_UPLOAD_BYTES),
    );
    if (bytes.length === 0) return null;
    const inspected = await ports.inspect(bytes, contentType);
    return { bytes, inspected };
  } catch {
    // SILENT: each well-known icon URL is a probe; one that is unreachable,
    // oversized, the wrong type or undecodable is simply not a candidate.
    return null;
  }
}

/** Fetch the best Workers-decodable logo candidate without writing anything. */
async function fetchVendorLogoCandidateWithPorts(
  website: string,
  ports: VendorLogoCandidatePorts,
): Promise<LogoCandidate | null> {
  const { origin, hostname } = normalizeVendorWebsite(website);
  const declared = ports.discoverIcons
    ? await ports.discoverIcons(origin).catch(() => [])
    : [];
  const candidates = await Promise.all([
    ...declared
      .slice(0, MAX_HTML_ICONS)
      .map((url) => readCandidate(url, ports)),
    readCandidate(new URL("/apple-touch-icon.png", origin).toString(), ports),
    readCandidate(
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=128`,
      ports,
    ),
  ]);
  return (
    candidates
      .filter((candidate): candidate is LogoCandidate => candidate !== null)
      .sort((a, b) => {
        const aSize = Math.max(a.inspected.width ?? 0, a.inspected.height ?? 0);
        const bSize = Math.max(b.inspected.width ?? 0, b.inspected.height ?? 0);
        return bSize - aSize;
      })[0] ?? null
  );
}

/** Fetch, verify, store, and attach one vendor logo from its recorded website. */
async function fetchAndAttachVendorLogoWithPorts<
  TDatabase,
  TActor,
  TOutput,
  TEntityId,
>(
  database: TDatabase,
  id: VendorShortcode,
  actor: TActor,
  ports: VendorLogoPorts<TDatabase, TActor, TOutput, TEntityId>,
  options?: VendorLogoWriteOptions<TDatabase>,
): Promise<{ output: TOutput; entityId: TEntityId }> {
  const current = await ports.getVendor(database, id);
  if (!current) {
    throw createAppError("VENDOR_NOT_FOUND", `Vendor not found: ${id}`);
  }
  if (!current.website) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Record a vendor website before fetching its logo.",
    );
  }

  const candidate = await fetchVendorLogoCandidateWithPorts(
    current.website,
    ports,
  );
  if (!candidate) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "No usable logo was found at the recorded vendor website.",
    );
  }

  const filename = ports.filenameForContentType(
    `vendor-${id}`,
    candidate.inspected.contentType,
  );
  const key = ports.generateImageKey(filename);
  await ports.upload({
    key,
    body: candidate.bytes,
    contentType: candidate.inspected.contentType,
  });

  let readyToCommit = false;
  let entityId: TEntityId;
  try {
    entityId = await ports.replaceVendorLogo(
      database,
      {
        id,
        expectedWebsite: current.website,
        ...(options?.skipIfPresent ? { skipIfPresent: true } : {}),
        image: {
          key,
          filename,
          size: candidate.bytes.length,
          ...candidate.inspected,
        },
      },
      actor,
      {
        onReadyToCommit: () => {
          readyToCommit = true;
        },
        deleteDetachedObjects: ports.deleteDetachedObjects,
        ...(options?.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
      },
    );
    if (!readyToCommit) {
      try {
        await ports.deleteUploadedObject(key);
      } catch (cleanupError) {
        log.error("Failed to roll back skipped vendor logo object", {
          error: cleanupError,
        });
      }
    }
  } catch (error) {
    // A failed commit acknowledgment can leave the new object referenced.
    if (!readyToCommit) {
      try {
        await ports.deleteUploadedObject(key);
      } catch (cleanupError) {
        log.error("Failed to roll back vendor logo object", {
          error: cleanupError,
        });
      }
    }
    throw error;
  }
  return { output: await ports.readVendorById(database, entityId), entityId };
}

const productionVendorLogoPorts: VendorLogoPorts<
  Database,
  ActorContext,
  RawVendorOut,
  VendorId
> = {
  deleteDetachedObjects: deleteStoredObjects,
  deleteUploadedObject: deleteS3Object,
  discoverIcons: discoverHtmlIcons,
  fetchResponse: fetchExternalResponse,
  filenameForContentType,
  generateImageKey,
  getVendor: readVendor,
  readVendorById,
  inspect: inspectImageFile,
  replaceVendorLogo,
  upload: uploadToS3,
};

/** Bind the logo workflow to real infrastructure or an explicit in-memory port. */
export function createVendorLogoService<TDatabase, TActor, TOutput, TEntityId>(
  ports: VendorLogoPorts<TDatabase, TActor, TOutput, TEntityId>,
) {
  return {
    fetchAndAttachVendorLogo: (
      database: TDatabase,
      id: VendorShortcode,
      actor: TActor,
      options?: VendorLogoWriteOptions<TDatabase>,
    ) => fetchAndAttachVendorLogoWithPorts(database, id, actor, ports, options),
  };
}

const productionVendorLogo = createVendorLogoService(productionVendorLogoPorts);
export const fetchAndAttachVendorLogo =
  productionVendorLogo.fetchAndAttachVendorLogo;
