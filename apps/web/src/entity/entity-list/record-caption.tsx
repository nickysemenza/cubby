import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { QueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode } from "react";

import { compactFieldRendererFor } from "~/entity/display/compact-field-renderers";
import {
  type DisplayField,
  renderCompactFieldValue,
} from "~/entity/display/field-value-renderers";
import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { peekEntityMetadata } from "~/entity/metadata";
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
  /** A bare number or yes: it says nothing without its label. */
  needsLabel: boolean;
  isNote?: boolean;
}

interface RecordCardMetadata {
  figure?: RecordCardFact;
  facts: RecordCardFact[];
  quality?: { status: DataQuality["status"]; missing: number };
}

/** Single-unit "1 each" adds visual noise on shelf cards; keep multi-unit or measured amounts. */
export function isSingleUnitEachAmount(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const amount = value as { value?: unknown; unit?: unknown };
  return amount.value === 1 && amount.unit === "each";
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
  if (format === "amount" && isSingleUnitEachAmount(value)) {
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

type CardFigureKind = "currency" | "amount" | null;

function cardFigureKind(field: DisplayField): CardFigureKind {
  if (
    field.display.format === "currency" ||
    field.display.format === "signedCurrency" ||
    field.control?.renderer === "money"
  ) {
    return "currency";
  }
  if (field.display.format === "amount") return "amount";
  return null;
}

function resolveCardTextOverride(
  row: object,
  field: DisplayField,
  resolution: ReturnType<typeof fieldResolutionFor>,
  /** Whether an empty value still draws something. */
  hasStandIn: boolean,
): { skip: true } | { skip: false; text: string | null } {
  const reference = readDisplayReferenceField(row, field);
  if (reference) {
    return reference.items.length === 0
      ? { skip: true }
      : { skip: false, text: null };
  }
  const rawValue = storedCardValue(row, field, resolution);
  if (isEmptyCardValue(rawValue, field.display.format) && !hasStandIn) {
    return { skip: true };
  }
  if (field.kind === "number" && rawValue === 0 && !cardFigureKind(field)) {
    return { skip: true };
  }
  if (field.kind === "json" && field.display.format === null) {
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      return { skip: true };
    }
    return {
      skip: false,
      text: field.display.valueOptions?.length ? null : rawValue,
    };
  }
  return { skip: false, text: null };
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
  /** Exactly these fields, in this order, instead of the record's own pick. */
  keys?: readonly string[],
): RecordCardMetadata {
  const metadata = peekEntityMetadata(queryClient, entity);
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
    ...new Set(
      keys ?? [
        ...(summary.list.shelf?.subtitle ?? []),
        ...summary.searchFacts,
        ...(summary.detail.hero.chip ? [summary.detail.hero.chip] : []),
        ...(summary.detail.hero.breadcrumb
          ? [summary.detail.hero.breadcrumb]
          : []),
        ...orderedListKeys,
      ],
    ),
  ].filter(
    (key) =>
      key !== titleField &&
      !SKIPPED_CARD_FIELD_KEYS.has(key) &&
      // Another field prints this one as its own text.
      !labelKeys.has(key),
  );

  let figure: RecordCardFact | undefined;
  let figureIsCurrency = false;
  const facts: RecordCardFact[] = [];

  for (const key of candidateKeys) {
    if (figure && figureIsCurrency && facts.length >= maxFacts) break;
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

    const extracted = resolveCardTextOverride(
      row,
      field,
      resolution,
      // A named field may still have a stand-in, such as a printed count.
      keys !== undefined &&
        compactFieldRendererFor(entity, field.key)?.(row) != null,
    );
    if (extracted.skip) continue;

    const figKind = cardFigureKind(field);
    if (figKind === "currency" && figureIsCurrency) continue;
    if (
      figKind !== "currency" &&
      !(figKind === "amount" && !figure) &&
      facts.length >= maxFacts
    ) {
      continue;
    }

    const node =
      extracted.text !== null
        ? extracted.text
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
      needsLabel:
        figKind === null &&
        (field.kind === "number" || field.kind === "boolean"),
      isNote: field.key === "note",
    };
    if (figKind === "currency") {
      if (figure && !figureIsCurrency && facts.length < maxFacts) {
        facts.push(figure);
      }
      figure = fact;
      figureIsCurrency = true;
    } else if (figKind === "amount" && !figure) {
      figure = fact;
    } else if (facts.length < maxFacts) {
      facts.push(fact);
    }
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
