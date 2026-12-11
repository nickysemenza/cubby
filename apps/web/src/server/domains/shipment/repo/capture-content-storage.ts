import {
  retainedMailContent,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";
import type { ExtractedCaptureEvidence } from "@cubby/schemas/shipment-evidence";

import {
  carrierFromHost,
  vendorPackageLink,
} from "~/server/domains/shipment/repo/carrier-recognition";
import {
  productionBlobStorage,
  putContentAddressedJsonBlob,
  type ObjectBlobStorage,
} from "~/server/generic/blob-storage/repo/blob-storage";
import { htmlWasm } from "~/server/wasm-html";

const SHIPMENT_CAPTURE_BLOB_PREFIX = "shipment-source-capture";

/**
 * Keep only URLs that shipment evidence readers actually inspect (carrier
 * tracking hosts or vendor package-tracker URLs). Marketing/click-tracker
 * redirect URLs stay in the raw R2 blob (`contentObjectKey`) instead of
 * bloating `extractedEvidence` and the `searchText` trigram index.
 */
function isShipmentEvidenceLink(href: string): boolean {
  return carrierFromHost(href) !== null || vendorPackageLink(href) !== null;
}

export const putShipmentCaptureContent = (
  content: RetainedMailContent,
  storage: ObjectBlobStorage = productionBlobStorage,
): Promise<string> =>
  putContentAddressedJsonBlob(
    storage,
    SHIPMENT_CAPTURE_BLOB_PREFIX,
    retainedMailContent,
    content,
  );

/**
 * Extract the exact text and link evidence `carrierCaptureEvidence` inspects
 * from an email's bodyText/bodyHtml so raw HTML never needs to stay in Postgres.
 */
export function extractEmailCaptureEvidence(originalContent: {
  bodyText?: string | null;
  bodyHtml?: string | null;
}): ExtractedCaptureEvidence {
  const compact = originalContent.bodyHtml
    ? htmlWasm.compact_email_html(originalContent.bodyHtml)
    : null;
  const texts = [originalContent.bodyText ?? "", compact?.text ?? ""].filter(
    Boolean,
  );
  const plainLinks = [
    ...(originalContent.bodyText ?? "").matchAll(/https?:\/\/[^\s<>"']+/g),
  ].map(([href]) => ({ href, text: "" }));
  return {
    texts,
    links: [...(compact?.links ?? []), ...plainLinks].filter((link) =>
      isShipmentEvidenceLink(link.href),
    ),
  };
}

function decodedLinkParts(href: string): string[] {
  const parts = [href];
  try {
    const parsed = new URL(href);
    try {
      parts.push(decodeURIComponent(parsed.pathname));
    } catch {
      // SILENT: malformed percent sequences in email href paths fall back to raw pathname.
      parts.push(parsed.pathname);
    }
    for (const value of parsed.searchParams.values()) {
      if (value) parts.push(value);
    }
  } catch {
    // SILENT: non-URL href tokens still index via the raw href pushed above.
  }
  return parts;
}

/**
 * Build the normalized uppercase whitespace-stripped search string indexed by
 * `ShipmentSourceCapture_searchText_gin_idx` for tracking-number lookups.
 * Includes decoded URL paths and query parameter values so percent-encoded
 * tracking references in links remain searchable.
 */
export function buildCaptureSearchText(
  source: { content?: string | null; url?: string | null },
  extracted: ExtractedCaptureEvidence | null,
): string {
  const parts: string[] = [];
  if (extracted) {
    parts.push(...extracted.texts);
    for (const link of extracted.links) {
      if (link.href && isShipmentEvidenceLink(link.href)) {
        parts.push(...decodedLinkParts(link.href));
      }
    }
  }
  if (source.content) parts.push(source.content);
  if (source.url) parts.push(...decodedLinkParts(source.url));
  return parts.join(" ").replace(/\s+/gu, "").toUpperCase();
}
