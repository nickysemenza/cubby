import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { QueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode } from "react";

import {
  type DisplayField,
  renderCompactFieldValue,
} from "~/entity/display/field-value-renderers";
import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";
import { readPathValue } from "~/entity/read-path";
import type { ImagePreviewMeta } from "~/ui/domain/image";

const qualitySummarySchema = dataQuality
  .pick({ status: true, gaps: true })
  .nullish();

const SKIPPED_CARD_FIELD_KEYS = new Set([
  "image",
  "images",
  "dataQuality",
  "dataGaps",
  "createdAt",
  "updatedAt",
  "notes",
  "description",
  "aiDescription",
  "summary",
  "detail",
  "reason",
  "comment",
  "message",
  "externalIds",
]);

interface RecordCardFact {
  key: string;
  label: string;
  node: ReactNode;
  isFigure: boolean;
  /** A bare number or yes: it says nothing without its label. */
  needsLabel: boolean;
  isNote?: boolean;
}

interface RecordCardMetadata {
  figure?: RecordCardFact;
  facts: RecordCardFact[];
  quality?: { status: DataQuality["status"]; missing: number };
}

function tryEntityMetadata(queryClient: QueryClient, entity: Entity) {
  if (
    queryClient.getQueryData(entityMetadataQueryOptions(entity).queryKey) !==
    undefined
  ) {
    return entityMetadata(queryClient, entity);
  }
  try {
    return entityMetadata(queryClient, entity);
  } catch {
    return null;
  }
}

function isEmptyCardValue(value: unknown, format?: string | null): boolean {
  if (
    value == null ||
    value === "" ||
    value === false ||
    (Array.isArray(value) && value.length === 0)
  ) {
    return true;
  }
  // Skip zero counts (e.g. 0 expenses) so cards prioritize real recorded facts.
  if (value === 0 && (format === "count" || format === "arrayCount")) {
    return true;
  }
  // Skip resolvedList rollups that only carry placeholder "Unknown" entries.
  if (format === "resolvedList" && Array.isArray(value)) {
    const hasKnown = value.some((item) => {
      if (!item || typeof item !== "object") return true;
      const entry = item as { label?: unknown; ref?: unknown };
      if (entry.ref != null) return true;
      return (
        typeof entry.label === "string" &&
        entry.label.trim().toLowerCase() !== "unknown"
      );
    });
    if (!hasKnown) return true;
  }
  return false;
}

/** The value a card tests for emptiness: the composed label first, then the path. */
function storedCardValue(
  row: object,
  field: DisplayField,
  resolution: ReturnType<typeof fieldResolutionFor>,
): unknown {
  const path = field.display.labelPath ?? field.display.readPath;
  if (path != null) return readPathValue(row, path);
  const resolved = resolution ? fieldValueOf(resolution) : undefined;
  return resolved !== undefined
    ? resolved
    : readPathValue(row, field.readKey ?? field.key);
}

/**
 * Dense metadata extracted from a list row for shelf cards and image hover
 * previews. Reads only fields already present on the row, skips unresolved
 * ("Waiting for Cubby") envelopes, and lifts the first monetary/amount figure
 * into its own prominent slot.
 */
export function recordCardMetadata(
  queryClient: QueryClient,
  entity: Entity,
  row: object,
  maxFacts = 3,
): RecordCardMetadata {
  const metadata = tryEntityMetadata(queryClient, entity);
  if (!metadata) return { facts: [] };

  const { summary, fields: fieldModel } = metadata;
  const titleField = summary.titleField;
  const fieldsByKey = new Map(
    fieldModel.fields.map((field) => [field.key, field]),
  );

  // Priority order: declared shelf subtitles, search facts, hero chip/breadcrumb,
  // then visible non-hidden list fields in declared order.
  const orderedListKeys = fieldModel.fields
    .filter(
      (field) =>
        field.display.list &&
        !field.display.listHidden &&
        !field.display.standard &&
        field.key !== titleField &&
        !SKIPPED_CARD_FIELD_KEYS.has(field.key) &&
        (field.control?.kind !== "textarea" || field.key === "note"),
    )
    .sort(
      (a, b) =>
        (a.display.listOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.display.listOrder ?? Number.MAX_SAFE_INTEGER),
    )
    .map((field) => field.key);

  const labelKeys = new Set(
    [...fieldsByKey.values()].map(({ display }) => display.labelPath),
  );
  const candidateKeys = [
    ...new Set([
      ...(summary.list.shelf?.subtitle ?? []),
      ...summary.searchFacts,
      ...(summary.detail.hero.chip ? [summary.detail.hero.chip] : []),
      ...(summary.detail.hero.breadcrumb
        ? [summary.detail.hero.breadcrumb]
        : []),
      ...orderedListKeys,
    ]),
  ].filter(
    (key) =>
      key !== titleField &&
      !SKIPPED_CARD_FIELD_KEYS.has(key) &&
      // Another field prints this one as its own text.
      !labelKeys.has(key),
  );

  let figure: RecordCardFact | undefined;
  const facts: RecordCardFact[] = [];

  for (const key of candidateKeys) {
    if (figure && facts.length >= maxFacts) break;
    if (!figure && facts.length >= maxFacts + 1) break;
    const field = fieldsByKey.get(key);
    if (!field) continue;
    if (
      field.kind === "json" &&
      field.display.format === null &&
      !field.display.readPath &&
      !field.display.labelPath
    ) {
      continue;
    }

    // Never surface pending "Waiting for Cubby" placeholders on cards or hover popups.
    const resolution = fieldResolutionFor(row, field.key);
    if (resolution?.result.kind === "missing") continue;

    let jsonTextValue: string | null = null;
    const reference = readDisplayReferenceField(row, field);
    if (reference) {
      if (reference.items.length === 0) continue;
    } else {
      const rawValue = storedCardValue(row, field, resolution);
      if (isEmptyCardValue(rawValue, field.display.format)) continue;
      if (field.kind === "number" && rawValue === 0) continue;
      if (field.kind === "json" && field.display.format === null) {
        if (typeof rawValue !== "string" || rawValue.trim().length === 0)
          continue;
        // A value from a listed set prints its label, never the stored code.
        if (!field.display.valueOptions?.length) jsonTextValue = rawValue;
      }
    }

    const isFigure =
      field.display.format === "currency" ||
      field.display.format === "signedCurrency" ||
      field.display.format === "amount" ||
      field.control?.renderer === "money";

    if (isFigure && figure) continue;
    if (!isFigure && facts.length >= maxFacts) continue;

    const node =
      jsonTextValue !== null
        ? jsonTextValue
        : renderCompactFieldValue(queryClient, entity, row, field, {
            singleLine: true,
          });
    const label =
      field.display.columnLabel && field.display.columnLabel.length >= 3
        ? field.display.columnLabel
        : field.label;
    const fact: RecordCardFact = {
      key: field.key,
      label,
      node,
      isFigure,
      needsLabel:
        !isFigure && (field.kind === "number" || field.kind === "boolean"),
      isNote: field.key === "note",
    };
    if (isFigure) figure = fact;
    else facts.push(fact);
  }

  const qualityEnvelope = fieldResolutionFor(row, "dataQuality");
  const parsedQuality =
    qualityEnvelope?.result.kind === "missing"
      ? null
      : readRecordField(row, "dataQuality", qualitySummarySchema);
  const quality = parsedQuality
    ? { status: parsedQuality.status, missing: parsedQuality.gaps.length }
    : undefined;

  return { figure, facts, quality };
}

/**
 * Compact hover-preview metadata for any table thumbnail or contact-sheet tile.
 */
export function recordHoverPreviewMeta(
  queryClient: QueryClient,
  entity: Entity,
  row: object,
  options?: { photoCount?: number; representation?: string },
): ImagePreviewMeta {
  const titleRaw = readPathValue(row, entityRoster[entity].titleField);
  const title =
    typeof titleRaw === "string" && titleRaw.trim().length > 0
      ? titleRaw.trim()
      : undefined;
  const { figure, facts } = recordCardMetadata(queryClient, entity, row, 2);
  const items: Array<{ key: string; node: ReactNode; figure?: boolean }> = [
    ...(figure ? [{ key: figure.key, node: figure.node, figure: true }] : []),
    ...facts.map((fact) => ({ key: fact.key, node: fact.node })),
  ];
  const subtitle =
    items.length > 0 ? (
      <>
        {items.map((item, index) => (
          <Fragment key={item.key}>
            {index > 0 && (
              <span aria-hidden className="text-muted-foreground/50">
                ·
              </span>
            )}
            <span
              className={
                item.figure
                  ? "shrink-0 font-mono font-medium text-foreground tabular-nums"
                  : "min-w-0 truncate"
              }
            >
              {item.node}
            </span>
          </Fragment>
        ))}
      </>
    ) : undefined;

  const metaParts = [
    options?.representation,
    options?.photoCount && options.photoCount > 1
      ? `${options.photoCount} photos`
      : undefined,
  ].filter(Boolean);

  return {
    title,
    subtitle,
    meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
    photoCount: options?.photoCount,
  };
}
