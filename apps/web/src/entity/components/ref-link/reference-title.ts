import { displayCoverField } from "@cubby/schemas/display-images";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { queryOptions } from "@tanstack/react-query";
import { chunk } from "es-toolkit";
import { z } from "zod";

import { entityListFor } from "~/entity/entity-list-query";
import { entitySupportsDisplayImage } from "~/entity/entity-media/entity-display-images";
import { readRecordField } from "~/entity/entity-references";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import type { CubbyOperationMeta } from "~/integrations/tanstack-query/operation-meta";
import type { RecordPillFact } from "~/ui/domain/record-pill";

import { recordFact, recordQualifier } from "../record-pill-identity";

export type ReferenceTitle = {
  title: string | null;
  emoji: string | null;
  qualifier: string | null;
  fact: RecordPillFact | null;
  /** Authoritative cover from the same `entity.list` read when resolved. */
  displayImage?: ImageUrlSummary | null;
};

const REFERENCE_TITLE_CHUNK = 100;

export const isTitledReferenceEntity = (entity: string): entity is ListEntity =>
  listEntities.some((candidate) => candidate === entity);

const titleRow = z.looseObject({ id: z.string() });
const text = z.string().nullish();

type Waiter = {
  strong: boolean;
  resolve: (value: ReferenceTitle | null) => void;
  reject: (error: unknown) => void;
};

const metaByEntity = new Map<ListEntity, CubbyOperationMeta>();
const pending = new Map<ListEntity, Map<string, Waiter[]>>();
let scheduled: ReturnType<typeof setTimeout> | undefined;

function titlePlan(entity: ListEntity, ids: readonly string[]) {
  const { titleField, recordEmojiField, recordQualifierField, recordFact } =
    entityRoster[entity];
  const params = {
    filters: { ids: [...ids] },
    pagination: { pageIndex: 0, pageSize: ids.length },
    includeCount: false,
    // The pill's declared slots (including cover thumbnail) ride the one read
    // its title already makes so mounted pills avoid follow-up displayImages RPCs.
    fields: [
      titleField,
      recordEmojiField,
      recordQualifierField,
      recordFact?.field,
      ...(entitySupportsDisplayImage(entity) ? ["displayCover"] : []),
    ].filter((field) => field != null),
  };
  return entityListFor(entity).selectedListQueryPlan(params);
}

async function readTitles(
  entity: ListEntity,
  ids: readonly string[],
  waiters: ReadonlyMap<string, readonly Waiter[]>,
) {
  const { titleField, recordEmojiField } = entityRoster[entity];
  try {
    const result = await titlePlan(entity, ids).execute(
      new AbortController().signal,
      ids.some((id) => waiters.get(id)?.some((waiter) => waiter.strong))
        ? "strong"
        : undefined,
    );
    const rows = new Map<string, z.infer<typeof titleRow>>();
    for (const item of result.items) {
      const row = titleRow.parse(item);
      rows.set(row.id, row);
    }
    for (const id of ids) {
      const row = rows.get(id);
      const parsedCover =
        row && "displayCover" in row && row.displayCover != null
          ? displayCoverField.safeParse(row.displayCover)
          : undefined;
      const displayImage: ImageUrlSummary | null | undefined =
        !entitySupportsDisplayImage(entity)
          ? null
          : parsedCover?.success
            ? parsedCover.data.image
              ? {
                  url: parsedCover.data.image.url,
                  ...(parsedCover.data.image.representations
                    ? {
                        representations: parsedCover.data.image.representations,
                      }
                    : {}),
                }
              : null
            : undefined;
      const value: ReferenceTitle | null = row
        ? {
            // A derived title (a Vendor Account's `<Vendor> · <member>`)
            // arrives as a field envelope, not a top-level column.
            title: readRecordField(row, titleField, text) ?? null,
            emoji: recordEmojiField
              ? (readRecordField(row, recordEmojiField, text) ?? null)
              : null,
            qualifier: recordQualifier(entity, row),
            fact: recordFact(entity, row),
            ...(displayImage !== undefined ? { displayImage } : {}),
          }
        : null;
      for (const waiter of waiters.get(id) ?? []) waiter.resolve(value);
    }
  } catch (error) {
    for (const id of ids)
      for (const waiter of waiters.get(id) ?? []) waiter.reject(error);
  }
}

function flush() {
  scheduled = undefined;
  const taken = [...pending];
  pending.clear();
  for (const [entity, waiters] of taken)
    for (const ids of chunk([...waiters.keys()], REFERENCE_TITLE_CHUNK))
      void readTitles(entity, ids, waiters);
}

/** Links rendered in one commit share one selected-field read per entity. */
function loadReferenceTitle(
  entity: ListEntity,
  id: string,
  strong: boolean,
): Promise<ReferenceTitle | null> {
  return new Promise((resolve, reject) => {
    const waiters = pending.get(entity) ?? new Map<string, Waiter[]>();
    pending.set(entity, waiters);
    waiters.set(id, [...(waiters.get(id) ?? []), { strong, resolve, reject }]);
    scheduled ??= setTimeout(flush, 0);
  });
}

/**
 * The label a by-id reference link needs: the record's title, mark and
 * declared pill slots, not its whole detail projection. Cache tags follow the entity's list reads, so a
 * change to the entity rereads its labels.
 */
export function referenceTitleQueryOptions(entity: ListEntity, id: string) {
  let meta = metaByEntity.get(entity);
  if (!meta) {
    meta = titlePlan(entity, [id]).meta;
    metaByEntity.set(entity, meta);
  }
  return queryOptions({
    queryKey: ["referenceTitle", entity, id] as const,
    queryFn: ({ client, queryKey }) =>
      loadReferenceTitle(
        entity,
        id,
        client.getQueryState(queryKey)?.isInvalidated === true,
      ),
    meta,
  });
}
