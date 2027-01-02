import type { Entity } from "@cubby/schemas/entity";
import { fieldSuggestionContextKeys } from "@cubby/schemas/field-suggestion";

import { referenceAllocationsKey } from "~/entity/entity-references";
import type { EntityMetadataSlice } from "~/entity/generated/entity-metadata-types.gen";

export const DEFAULT_LIST_COLUMN_VISIBILITY = {
  machineryGap: false,
  machineryActor: false,
  machineryAttempts: false,
  machineryCost: false,
  machineryEta: false,
  createdAt: false,
  updatedAt: false,
} as const;

/** Preloads and mounted tables preserve the same member-owned visibility. */
export const listReadVisibility = (
  visibility: Readonly<Record<string, boolean>>,
) => ({
  ...DEFAULT_LIST_COLUMN_VISIBILITY,
  ...visibility,
});

/** Search alone keeps relevance paging; other filters need exact membership counts. */
export const listReadNeedsCount = (
  primarySearchKey: string | undefined,
  filterIds: readonly string[],
): boolean => filterIds.some((id) => id !== primarySearchKey);

const readRoot = (path: string | null | undefined) =>
  path?.split(".")[0]?.split("[")[0];

/**
 * What the shared state and progress cells and the title cell read whether
 * or not their own columns show: a state's reason, wait and stalled flag,
 * the progress note, the kind tag and the declared second line.
 */
function declaredPresentationReads(metadata: EntityMetadataSlice): string[] {
  const state: {
    field: string;
    reason?: string;
    wait?: string;
    stalled?: string;
  } | null = metadata.summary.state;
  const progress: { field: string; note?: string } | null =
    metadata.summary.progress;
  const secondLine = metadata.summary.list.titleSubtitle
    ? (metadata.summary.list.shelf?.subtitle ?? [])
    : [];
  return [
    state?.field,
    state?.reason,
    state?.wait,
    state?.stalled,
    progress?.field,
    progress?.note,
    metadata.summary.kind?.field,
    ...secondLine,
  ].flatMap((key) => {
    if (!key) return [];
    const field = metadata.fields.fields.find((entry) => entry.key === key);
    const label = readRoot(field?.display.labelPath);
    return [
      readRoot(field?.display.readPath) ?? field?.readKey ?? key,
      ...(label ? [label] : []),
    ];
  });
}

type MetadataField = EntityMetadataSlice["fields"]["fields"][number];

function isListFieldVisible(
  field: MetadataField,
  visibility: Readonly<Record<string, boolean>>,
): boolean {
  if (!field.display.list) return false;
  const column = field.display.columnId ?? field.key;
  return !(
    visibility[column] === false ||
    (visibility[column] === undefined && field.display.listHidden)
  );
}

function addSuggestionContextReads(
  metadata: EntityMetadataSlice,
  entity: Entity,
  field: MetadataField,
  readable: ReadonlySet<string>,
  wanted: Set<string>,
): void {
  const suggestion = field.control?.suggest;
  if (!suggestion) return;
  for (const key of fieldSuggestionContextKeys(entity, [
    ...suggestion.basis,
    field.key,
  ])) {
    const dependency = metadata.fields.fields.find(
      (entry) => entry.key === key,
    );
    const read =
      dependency?.readKey === null
        ? readRoot(dependency.display.readPath)
        : (dependency?.readKey ?? key);
    // Intent-only inputs without a public projection are unavailable on
    // complete roster rows too; they are not extra list fields to request.
    if (read && readable.has(read)) wanted.add(read);
    if (!dependency?.reference) continue;
    const base = dependency.key.replace(/Ids?$/u, "");
    for (const label of [
      readRoot(dependency.display.labelPath),
      `${base}Name`,
      base,
    ]) {
      if (label && readable.has(label)) wanted.add(label);
    }
  }
}

function addFieldCellReads(
  field: MetadataField,
  readable: ReadonlySet<string>,
  wanted: Set<string>,
): void {
  const cell = field.display.cell;
  if (cell?.kind === "money" && cell.tooltipPath) {
    const root = readRoot(cell.tooltipPath);
    if (root && readable.has(root)) wanted.add(root);
  }
  if (cell?.kind === "count" && cell.denominatorPath) {
    const root = readRoot(cell.denominatorPath);
    if (root && readable.has(root)) wanted.add(root);
  }
}

function addVisibleFieldReads(
  metadata: EntityMetadataSlice,
  entity: Entity,
  field: MetadataField,
  readable: ReadonlySet<string>,
  wanted: Set<string>,
): void {
  if ("readFields" in field.display) {
    for (const dependency of field.display.readFields ?? []) {
      wanted.add(dependency);
    }
  }
  addSuggestionContextReads(metadata, entity, field, readable, wanted);
  // Standard thumbnails use displayCover or their renderer's explicit
  // dependencies; the synthetic column id is not a canonical read key.
  if (field.display.standard === "image") return;
  const read =
    readRoot(field.explanation?.projections?.list) ??
    readRoot(field.display.readPath) ??
    field.readKey;
  if (read) wanted.add(read);
  const label = readRoot(field.display.labelPath);
  if (label) wanted.add(label);
  addFieldCellReads(field, readable, wanted);
  if (field.reference && !field.reference.multiple) {
    const allocations = referenceAllocationsKey(field.key);
    if (readable.has(allocations)) wanted.add(allocations);
  }
}

/** Pure projection computation from an admitted entity metadata slice. */
export function declaredListReadProjectionFromMetadata(
  metadata: EntityMetadataSlice,
  entity: Entity,
  visibility: Readonly<
    Record<string, boolean>
  > = DEFAULT_LIST_COLUMN_VISIBILITY,
): string[] {
  // Every roster injects a locked image column, including entities that only
  // borrow photos and declare no image field of their own.
  const wanted = new Set<string>([
    "id",
    metadata.summary.titleField,
    "displayCover",
    "machinery",
  ]);
  const readable = new Set<string>([
    ...metadata.fields.output,
    ...metadata.envelopeFields,
  ]);
  // Standard columns also inject Quality without a declared entity field. A
  // declared `dataQuality.listHidden` starts it hidden, like any column.
  const quality = metadata.fields.fields.find(
    (field) => (field.display.columnId ?? field.key) === "dataQuality",
  );
  if (
    (visibility.dataQuality ?? !quality?.display.listHidden) &&
    readable.has("dataQuality")
  )
    wanted.add("dataQuality");
  // The record mark leads the locked image column, so it is read with every
  // row although the emoji field itself is not a list column.
  for (const mark of [
    metadata.summary.recordEmojiField,
    metadata.summary.recordGlyph?.field,
  ])
    if (mark && readable.has(mark)) wanted.add(mark);
  for (const field of metadata.fields.fields) {
    if (!isListFieldVisible(field, visibility)) continue;
    addVisibleFieldReads(metadata, entity, field, readable, wanted);
  }
  for (const read of declaredPresentationReads(metadata))
    if (readable.has(read)) wanted.add(read);
  // Audit columns are requested only when the shared presentation exposes them.
  if (visibility.createdAt !== false) wanted.add("createdAt");
  if (visibility.updatedAt !== false) wanted.add("updatedAt");
  return [...wanted].sort();
}
