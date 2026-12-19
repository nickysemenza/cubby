import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import {
  imageUrlSummary,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { skipToken, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo, type ReactNode } from "react";
import { z } from "zod";

import { entityLabel, isBrowserRoutedEntity } from "~/entity/entities";
import {
  entityPreviewQueryOptions,
  isDetailEntity,
} from "~/entity/entity-query";
import { readRecordField } from "~/entity/entity-references";
import type { DetailEntity } from "~/entity/model/detail-contracts";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import type { RecordPillFact } from "~/ui/domain/record-pill";
import { Skeleton } from "~/ui/primitives/skeleton";

import { recordFact, recordQualifier } from "../record-pill-identity";
import { InlineRefLink } from "./inline";
import { ChipRefLink } from "./leaf";
import {
  isTitledReferenceEntity,
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "./reference-title";

const isNamedEntity = (
  entity: Entity,
): entity is DetailEntity & BrowserRoutedEntity =>
  isBrowserRoutedEntity(entity) && isDetailEntity(entity);

const namedRecordSchema = z.looseObject({
  id: z.string().optional(),
  emoji: z.string().nullish(),
});

/**
 * A detail read of a merged-away code answers with the surviving record. The
 * link then leads to the survivor and shows the code it replaced.
 */
const survivorOf = (requested: string, record: unknown) => {
  const id = namedRecordSchema.safeParse(record).data?.id;
  return id && id !== requested ? id : null;
};

// These detail records retain their richer inline relationship presentation.
const FETCHABLE = [
  "product",
  "location",
  "recipe",
  "ingredient",
] as const satisfies readonly Entity[];
type FetchableEntity = (typeof FETCHABLE)[number];

const isFetchableEntity = (entity: Entity): entity is FetchableEntity =>
  FETCHABLE.some((candidate) => candidate === entity);

type ByIdRefLinkProps = {
  entityKind: Entity;
  entityId: string;
  name?: string | null;
  parent?: string | null;
  qualifier?: string | null;
  fact?: RecordPillFact | null;
  displayImage?: ImageUrlSummary | null;
  emoji?: string | null;
  fallback?: ReactNode;
  bare?: boolean;
  className?: string;
};

function renderNamedRecordChip({
  entityKind,
  entityId,
  data,
  parent,
  qualifier,
  fact,
  displayImage,
  emoji,
  fallback,
  bare,
  className,
}: Omit<ByIdRefLinkProps, "name"> & {
  entityKind: DetailEntity & BrowserRoutedEntity;
  data: unknown;
}) {
  const record = namedRecordSchema.safeParse(data);
  const survivor = survivorOf(entityId, data);
  const fetchedImages = record.success
    ? readRecordField(
        record.data,
        "displayImages",
        z.array(imageUrlSummary).nullish(),
      )
    : undefined;
  const fetchedImage =
    fetchedImages !== undefined ? (fetchedImages?.[0] ?? null) : undefined;
  return (
    <ChipRefLink
      entity={entityKind}
      id={survivor ?? entityId}
      replaced={survivor ? entityId : null}
      parent={parent}
      bare={bare}
      className={className}
      fallback={fallback}
      emoji={emoji ?? (record.success ? record.data.emoji : undefined)}
      qualifier={
        qualifier ??
        (record.success ? recordQualifier(entityKind, record.data) : null)
      }
      fact={
        fact ?? (record.success ? recordFact(entityKind, record.data) : null)
      }
      deleted={!record.success}
      name={
        record.success
          ? readRecordField(
              record.data,
              entityRoster[entityKind].titleField,
              z.string().catch(""),
            ) || `Untitled ${entityLabel(entityKind).toLowerCase()}`
          : entityId
      }
      // Preserve caller-supplied image; otherwise fall back to fetched cover
      // or `undefined` so the chip reads the surrounding display-image provider.
      displayImage={displayImage !== undefined ? displayImage : fetchedImage}
    />
  );
}

/**
 * A "smart" link that fetches entity data by ID and renders the appropriate
 * link. Uses React Query caching so multiple links with the same ID won't
 * cause duplicate fetches.
 */
export function ByIdRefLink({
  entityKind,
  entityId,
  name,
  parent,
  qualifier,
  fact,
  displayImage,
  emoji,
  fallback,
  bare,
  className,
}: ByIdRefLinkProps) {
  const hydrated = useHydrated();
  // Legacy audit references carried UUIDs for these kinds; only public record
  // shortcodes may enter the detail transport or a record URL.
  const legacyReference =
    (entityKind === "inventory" || entityKind === "cookbook") &&
    !shortcodeSchema(entityKind).safeParse(entityId).success;
  // Unsupported runtime kinds and legacy UUID references skip the query. A
  // listable record outside the four rich inline kinds needs only its title and
  // mark, so links rendered together share one selected-field read.
  const titled =
    isNamedEntity(entityKind) &&
    !isFetchableEntity(entityKind) &&
    isTitledReferenceEntity(entityKind)
      ? entityKind
      : null;
  const titleQueryOptions = useMemo(
    () =>
      titled && !legacyReference && !name
        ? referenceTitleQueryOptions(titled, entityId)
        : { queryKey: ["invalid"] as const, queryFn: skipToken },
    [titled, entityId, name, legacyReference],
  );
  // SAFETY: the skipped placeholder never executes; a title query is typed.
  const titleQuery = useQuery<ReferenceTitle | null>(
    titleQueryOptions as never,
  );
  // The title read has no row for a code that merged away or was deleted.
  // Only then does the detail read run: it answers a merged code with its
  // survivor, which tells the two apart.
  const untitled = titled !== null && titleQuery.data === null;
  const queryOptions = useMemo(
    () =>
      isNamedEntity(entityKind) &&
      !legacyReference &&
      !name &&
      (!titled || untitled)
        ? entityPreviewQueryOptions(entityKind, entityId)
        : { queryKey: ["invalid"] as const, queryFn: skipToken },
    [entityKind, entityId, name, legacyReference, titled, untitled],
  );

  // SAFETY: the options union is narrowed by the named entity guard, but
  // React Query's generic overload cannot express that correlation.
  const query = useQuery(queryOptions as never);

  if (entityKind === "inventory" && legacyReference) {
    return <span className="text-sm font-medium">Inventory Entry</span>;
  }

  if (entityKind === "cookbook" && legacyReference) {
    return (
      <a href="/cookbooks" className="text-sm font-medium hover:underline">
        Cookbook
      </a>
    );
  }

  if (name && isNamedEntity(entityKind)) {
    return (
      <ChipRefLink
        entity={entityKind}
        id={entityId}
        name={name}
        parent={parent}
        qualifier={qualifier}
        fact={fact}
        displayImage={displayImage}
        emoji={emoji}
        fallback={fallback}
        bare={bare}
        className={className}
      />
    );
  }

  // The SSR query stream may settle before hydration. Both initial renders
  // must retain the loading label rather than disagree on the linked name.
  const active = titled && !untitled ? titleQuery : query;
  if (isNamedEntity(entityKind) && (!hydrated || active.isPending)) {
    return (
      <output
        aria-busy="true"
        className={cn("inline-flex items-center", className)}
      >
        <Skeleton className="h-3.5 w-24 rounded-chip" />
        <span className="sr-only">Loading…</span>
      </output>
    );
  }
  if (isNamedEntity(entityKind) && active.isError && !untitled)
    return <span className="text-destructive">{active.error.message}</span>;

  if (titled && !(untitled && survivorOf(entityId, query.data))) {
    // The title read answers `null` for a record that no longer exists.
    const label = titleQuery.data ?? null;
    return (
      <ChipRefLink
        entity={titled}
        id={entityId}
        parent={parent}
        bare={bare}
        className={className}
        displayImage={
          displayImage !== undefined ? displayImage : label?.displayImage
        }
        fallback={fallback}
        emoji={emoji ?? label?.emoji ?? undefined}
        qualifier={qualifier ?? label?.qualifier}
        fact={fact ?? label?.fact}
        deleted={label === null}
        // A deleted record keeps its code: nothing else still names it.
        name={
          label
            ? label.title || `Untitled ${entityLabel(titled).toLowerCase()}`
            : entityId
        }
      />
    );
  }

  if (!isFetchableEntity(entityKind) && isNamedEntity(entityKind)) {
    return renderNamedRecordChip({
      entityKind,
      entityId,
      data: query.data,
      parent,
      qualifier,
      fact,
      displayImage,
      emoji,
      fallback,
      bare,
      className,
    });
  }

  if (isFetchableEntity(entityKind) && query.data) {
    const cover = readRecordField(
      query.data,
      "displayImages",
      z.array(imageUrlSummary).nullish(),
    )?.[0];
    return (
      <InlineRefLink
        displayImage={
          displayImage !== undefined ? displayImage : (cover ?? null)
        }
        parent={parent}
        qualifier={qualifier}
        fact={fact}
        emoji={emoji}
        fallback={fallback}
        entity={entityKind}
        // SAFETY: the preview query options and this discriminant are selected
        // by the same fetchable entity guard above.
        data={query.data as never}
        replaced={survivorOf(entityId, query.data) ? entityId : null}
        bare={bare}
        className={className}
      />
    );
  }

  // A fetchable type with no data → the entity was deleted.
  if (isFetchableEntity(entityKind))
    return (
      <ChipRefLink
        entity={entityKind}
        id={entityId}
        name={entityId}
        parent={parent}
        qualifier={qualifier}
        fact={fact}
        displayImage={displayImage ?? null}
        emoji={emoji}
        fallback={fallback}
        bare={bare}
        className={className}
        deleted
      />
    );
  // An audit row carrying an entityKind outside our union → just label it.
  return <span className="text-sm text-muted-foreground">{entityKind}</span>;
}
