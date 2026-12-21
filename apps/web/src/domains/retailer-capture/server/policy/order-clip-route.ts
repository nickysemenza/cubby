import type {
  BrowserClipIntent,
  BrowserClipTrigger,
} from "@cubby/schemas/browser-companion";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import type { PurchaseState } from "../repo/purchase-state";
import { tenderClean } from "./ai-receipt-extraction";

export type PreReadOrderRoute =
  | { kind: "dedupe"; held: boolean }
  | { kind: "hold"; reasons: string[]; useTier1Preview: boolean }
  | { kind: "read_to_enrich" }
  | { kind: "read_order" };

const needsEnrichment = (state: PurchaseState) =>
  state.itemized &&
  (state.unlinkedItemCount > 0 || state.missingCoverCount > 0);

const isCurrentFingerprint = (value: string | null): value is string =>
  value !== null && (value.startsWith("v3:") || value.startsWith("client:"));

const centsOf = (value: number) => Math.round(value * 100);

/**
 * Pure pre-read routing decision for an order clip.
 *
 * Evaluated in strict safety order before any AI model read:
 * 1. An unreleased hold always wins (deduped only on an unchanged passive visit).
 * 2. Read-to-enrich runs when there are zero conflict cues and either the
 *    member explicitly requested `intent: "enrich"` or a `save` revisits an
 *    itemized order missing covers with a staged evidence image and matching
 *    v3 receipt fingerprint.
 * 3. An unchanged passive revisit of an existing Purchase dedupes cleanly.
 * 4. A passive visit to an unknown/ambiguous store stops without paying for AI.
 * 5. Otherwise proceed to read the receipt.
 */
export function decidePreReadOrderRoute(input: {
  intent: BrowserClipIntent;
  trigger: BrowserClipTrigger;
  held: boolean;
  cues: readonly string[];
  fingerprint: string | null;
  recordedFingerprint: string | null;
  hasExistingPurchase: boolean;
  existingState: PurchaseState | null;
  hasStagedEvidenceImage: boolean;
  vendorResolved: boolean;
  storeKind: "resolved" | "unknown" | "ambiguous";
}): PreReadOrderRoute {
  const passive = input.trigger === "passive";
  // Legacy unprefixed (pre-v3) fingerprints are treated as absent so revisiting
  // an order settled under v2 gets first-visit handling rather than looking changed.
  const effectiveRecorded = isCurrentFingerprint(input.recordedFingerprint)
    ? input.recordedFingerprint
    : null;
  const unchanged =
    input.fingerprint !== null && effectiveRecorded === input.fingerprint;

  if (input.held) {
    return passive && unchanged
      ? { kind: "dedupe", held: true }
      : {
          kind: "hold",
          reasons: ["existing_browser_hold"],
          useTier1Preview: false,
        };
  }

  const wantsEnrichment =
    input.intent === "enrich" ||
    (input.intent === "save" &&
      input.existingState !== null &&
      needsEnrichment(input.existingState) &&
      input.existingState.missingCoverCount > 0 &&
      input.hasStagedEvidenceImage &&
      unchanged);

  if (input.cues.length === 0 && wantsEnrichment) {
    return { kind: "read_to_enrich" };
  }

  if (passive && unchanged && input.hasExistingPurchase) {
    return { kind: "dedupe", held: false };
  }

  if (!input.vendorResolved && passive) {
    return {
      kind: "hold",
      reasons: [`vendor_${input.storeKind}`],
      useTier1Preview: true,
    };
  }

  return { kind: "read_order" };
}

/**
 * Whether a first passive visit (no v3 `recordedFingerprint`) to an already
 * itemized Purchase needing enrichment may enrich directly after a clean AI
 * read without running money-lock ingestion/settlement.
 *
 * Every financial-equivalence and conflict check must pass: matching grand
 * total in minor units, zero conflict cues, zero refunds, zero warnings, clean
 * conservation, non-split tender, and at least one verified enrichment asset.
 */
export function canFirstVisitEnrich(input: {
  trigger: BrowserClipTrigger;
  intent: BrowserClipIntent;
  recordedFingerprint: string | null;
  existing: {
    state: PurchaseState;
    totalMinor: bigint | null;
  } | null;
  extracted: BrowserExtractedOrder;
  cues: readonly string[];
  conservation: string | null;
  hasEnrichmentData: boolean;
}): boolean {
  const effectiveRecorded = isCurrentFingerprint(input.recordedFingerprint)
    ? input.recordedFingerprint
    : null;
  if (
    input.trigger !== "passive" ||
    input.intent !== "save" ||
    effectiveRecorded !== null ||
    !input.existing ||
    input.existing.state.hasHeldEvidence ||
    !needsEnrichment(input.existing.state) ||
    !input.hasEnrichmentData
  )
    return false;
  const paymentClean =
    (input.extracted.payments.length === 0 &&
      input.extracted.tender === "not_printed" &&
      input.extracted.tenderNotes.length === 0) ||
    tenderClean(input.extracted);
  if (
    input.cues.length > 0 ||
    input.conservation !== null ||
    input.extracted.refunds.length > 0 ||
    input.extracted.warnings.length > 0 ||
    input.extracted.confidence === "low" ||
    !paymentClean ||
    input.extracted.lines.length === 0 ||
    input.extracted.total === null ||
    input.existing.totalMinor === null
  )
    return false;
  return BigInt(centsOf(input.extracted.total)) === input.existing.totalMinor;
}
