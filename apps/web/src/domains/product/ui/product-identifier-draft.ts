import {
  externalIdInput,
  GTIN_KIND,
  GTIN_SOURCE,
  identifierKindPresentation,
  externalIdKind,
} from "@cubby/schemas/external-id";

import type {
  CollectionDraft,
  CollectionRow,
} from "~/entity/editing/collection-edit";
import { wasm } from "~/lib/wasm";

export type IdentifierRow = CollectionDraft["collectionEdit"]["rows"][number];
type IdentifierProblem = {
  field: "source" | "kind" | "externalId" | "url";
  message: string;
};

const text = (value: CollectionRow[string] | undefined) =>
  typeof value === "string" ? value : "";

const INVALID_BARCODE = "Enter a valid UPC, EAN, GTIN or ISBN.";
const ALREADY_LISTED = "Already listed. Edit the existing identifier.";
const SAVED_ELSEWHERE =
  "Already saved on this product. Undo its removal or replacement instead.";

const canonicalBarcode = (raw: string): string | null =>
  wasm.scan_code_gtin14(raw) ?? null;

/** A saved row keeps its group while its replacement is being typed. */
export const isBarcodeRow = (row: IdentifierRow) =>
  (row.baseline ?? row.value)?.kind === GTIN_KIND;

const slotOf = (value: CollectionRow) =>
  JSON.stringify([text(value.source).trim().toLowerCase(), value.kind]);

const identityOf = (value: CollectionRow) => {
  const code = text(value.externalId);
  return JSON.stringify([
    slotOf(value),
    value.kind === GTIN_KIND ? (canonicalBarcode(code) ?? code) : code,
  ]);
};

export const newIdentifierRow = (value: CollectionRow): IdentifierRow => ({
  localKey: crypto.randomUUID(),
  baseline: null,
  value,
  primaryIntent: false,
  replacing: false,
});

/** The typed spelling is kept: the lookup provider indexes the printed width. */
export const barcodeValue = (raw: string): CollectionRow => ({
  source: GTIN_SOURCE,
  kind: GTIN_KIND,
  externalId: raw.trim(),
});

/** The removed saved row that holds exactly this identity. */
export const removedMatch = (
  rows: readonly IdentifierRow[],
  value: CollectionRow,
) => {
  const identity = identityOf(value);
  return rows.find(
    (row) =>
      row.value === null &&
      row.baseline !== null &&
      identityOf(row.baseline) === identity,
  );
};

function shapeProblem(value: CollectionRow): IdentifierProblem | null {
  const parsed = externalIdInput.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    switch (issue?.path[0]) {
      case "source":
        return {
          field: "source",
          message: text(value.source).trim()
            ? "Use lowercase letters, numbers and hyphens, such as oak-supply."
            : "Enter a source.",
        };
      case "kind":
        return { field: "kind", message: "Choose a kind." };
      case "url":
        return { field: "url", message: "Enter a full URL or leave it empty." };
      default:
        return value.kind === GTIN_KIND
          ? { field: "externalId", message: INVALID_BARCODE }
          : { field: "externalId", message: "Enter an identifier." };
    }
  }
  if (!text(value.externalId).trim())
    return { field: "externalId", message: "Enter an identifier." };
  return parsed.data.kind === GTIN_KIND &&
    canonicalBarcode(parsed.data.externalId) === null
    ? { field: "externalId", message: INVALID_BARCODE }
    : null;
}

/** What stops this row from being saved. An untouched saved row is never judged here. */
export function identifierProblem(
  rows: readonly IdentifierRow[],
  row: IdentifierRow,
): IdentifierProblem | null {
  const { value } = row;
  if (value === null || (row.baseline !== null && !row.replacing)) return null;
  const shape = shapeProblem(value);
  if (shape) return shape;
  const identity = identityOf(value);
  for (const other of rows) {
    if (other.localKey === row.localKey) continue;
    if (other.value !== null && identityOf(other.value) === identity)
      return { field: "externalId", message: ALREADY_LISTED };
    if (other.baseline !== null && identityOf(other.baseline) === identity)
      return { field: "externalId", message: SAVED_ELSEWHERE };
  }
  return null;
}

/** Whether Save will leave this row primary for its source and kind. */
export function isPrimaryRow(
  rows: readonly IdentifierRow[],
  row: IdentifierRow,
  creating: boolean,
): boolean {
  if (row.value === null) return false;
  const slot = slotOf(row.value);
  const peers = rows.filter(
    (other) => other.value !== null && slotOf(other.value) === slot,
  );
  const explicit = peers.find((other) => other.primaryIntent);
  if (explicit) return explicit.localKey === row.localKey;
  const saved = peers.find(
    (other) =>
      other.baseline?.isPrimary === true && slotOf(other.baseline) === slot,
  );
  if (saved) return saved.localKey === row.localKey;
  // With its saved primary gone, the server promotes the oldest survivor; the
  // editor does not know the ages, so it names a primary only when it is certain.
  if (
    !creating &&
    peers.length > 1 &&
    peers.some((other) => other.baseline !== null)
  )
    return false;
  return peers[0]?.localKey === row.localKey;
}

export function makePrimary(
  rows: readonly IdentifierRow[],
  target: IdentifierRow,
  creating: boolean,
): IdentifierRow[] {
  if (target.value === null) return [...rows];
  const slot = slotOf(target.value);
  const cleared = rows.map((row) =>
    row.value !== null && slotOf(row.value) === slot
      ? { ...row, primaryIntent: false }
      : row,
  );
  const same = (row: IdentifierRow) => row.localKey === target.localKey;
  const current = cleared.find(same);
  // Returning to the saved primary is the absence of an intent, not a new one.
  return current && isPrimaryRow(cleared, current, creating)
    ? cleared
    : cleared.map((row) => (same(row) ? { ...row, primaryIntent: true } : row));
}

export function restoreRow(
  rows: readonly IdentifierRow[],
  restored: IdentifierRow,
): IdentifierRow[] {
  const { value } = restored;
  const claimed =
    value !== null &&
    rows.some(
      (row) =>
        row.primaryIntent &&
        row.value !== null &&
        slotOf(row.value) === slotOf(value),
    );
  return rows.map((row) =>
    row.localKey === restored.localKey
      ? { ...restored, primaryIntent: restored.primaryIntent && !claimed }
      : row,
  );
}

/** A create's primary GTIN, which the create input also takes as its `barcode`. */
export function primaryBarcode(rows: readonly IdentifierRow[]): string | null {
  const row = rows.find(
    (candidate) =>
      candidate.value?.kind === GTIN_KIND &&
      text(candidate.value.source) === GTIN_SOURCE &&
      isPrimaryRow(rows, candidate, true),
  );
  return text(row?.value?.externalId).trim() || null;
}

/** How one row is named on screen and in its actions' accessible names. */
export function describeIdentifier(value: CollectionRow) {
  const kind = externalIdKind.safeParse(value.kind).data;
  const source = text(value.source).trim();
  const code = text(value.externalId);
  if (kind === GTIN_KIND) {
    const canonical = canonicalBarcode(code);
    const isbn = canonical && wasm.isbn_from_gtin(canonical)?.isbn13;
    const label = `${source === GTIN_SOURCE ? "" : `${source} · `}${isbn ? "ISBN-13" : "GTIN"}`;
    return { label, code: isbn || code };
  }
  return {
    label: [source, kind && identifierKindPresentation[kind].label]
      .filter(Boolean)
      .join(" · "),
    code,
  };
}
