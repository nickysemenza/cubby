import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { QueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode } from "react";
import { z } from "zod";

import { renderCompactFieldValue } from "~/entity/display/entity-display";
import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";
import { readPathValue } from "~/entity/read-path";
import type { ImagePreviewMeta } from "~/ui/media/image";

/** A list row as card/hover summaries read it: an id and whichever fields it carries. */
const captionRowSchema = z.looseObject({ id: z.string() });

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

export interface RecordCardFact {
  key: string;
  label: string;
  node: ReactNode;
  isFigure: boolean;
}

export interface RecordCardMetadata {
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

function isEmptyCardValue(value: unknown): boolean {
  return (
    value == null ||
    value === "" ||
    value === false ||
    (Array.isArray(value) && value.length === 0)
  );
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
        field.control?.kind !== "textarea",
    )
    .sort(
      (a, b) =>
        (a.display.listOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.display.listOrder ?? Number.MAX_SAFE_INTEGER),
    )
    .map((field) => field.key);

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
  ].filter((key) => key !== titleField && !SKIPPED_CARD_FIELD_KEYS.has(key));

  let figure: RecordCardFact | undefined;
  const facts: RecordCardFact[] = [];

  for (const key of candidateKeys) {
    if (figure && facts.length >= maxFacts) break;
    if (!figure && facts.length >= maxFacts + 1) break;
    const field = fieldsByKey.get(key);
    if (!field) continue;
    if (field.kind === "json" && field.display.format === null) continue;

    // Never surface pending "Waiting for Cubby" placeholders on cards or hover popups.
    const resolution = fieldResolutionFor(row, field.key);
    if (resolution?.result.kind === "missing") continue;

    const reference = readDisplayReferenceField(row, field);
    if (reference) {
      if (reference.items.length === 0) continue;
    } else {
      const resolvedValue = resolution ? fieldValueOf(resolution) : undefined;
      const rawValue =
        resolvedValue !== undefined
          ? resolvedValue
          : readPathValue(
              row,
              field.display.readPath ?? field.readKey ?? field.key,
            );
      if (isEmptyCardValue(rawValue)) continue;
    }

    const isFigure =
      field.display.format === "currency" ||
      field.display.format === "signedCurrency" ||
      field.display.format === "amount" ||
      field.control?.renderer === "money";

    if (isFigure && figure) continue;
    if (!isFigure && facts.length >= maxFacts) continue;

    const node = renderCompactFieldValue(queryClient, entity, row, field, {
      singleLine: true,
    });
    const fact: RecordCardFact = {
      key: field.key,
      label: field.label,
      node,
      isFigure,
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

/**
 * A record's single-line caption: the first declared `shelf.subtitle` field
 * with a value, rendered through its declared format.
 */
export function recordCaption(
  queryClient: QueryClient,
  entity: Entity,
  row: z.infer<typeof captionRowSchema>,
): ReactNode {
  const metadata = tryEntityMetadata(queryClient, entity);
  if (!metadata) return undefined;
  const subtitle = metadata.summary.list.shelf?.subtitle ?? [];
  const fields = metadata.fields.fields;
  for (const key of subtitle) {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field) continue;
    const resolution = fieldResolutionFor(row, field.key);
    if (resolution?.result.kind === "missing") continue;
    const value = readPathValue(row, field.readKey ?? field.key);
    if (
      value == null ||
      value === "" ||
      (Array.isArray(value) && value.length === 0)
    )
      continue;
    return renderCompactFieldValue(queryClient, entity, row, field);
  }
  return undefined;
}
