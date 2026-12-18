import type { SearchDestination, SearchHit } from "@cubby/schemas/search";
import { locationTypeValues } from "@cubby/schemas/values/location-type-theme";
import { cn } from "cn";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { RecordEmoji } from "~/entity/components/record-emoji";
import { EntityIcon, entities, entityDetailParams } from "~/entity/entities";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import { IconTile } from "~/ui/domain/icon-tile";
import { HighlightMatch } from "~/ui/primitives/highlight-match";

import { getLocationIcon, getLocationTypeColor } from "./location-type-theme";

export type { SearchHit } from "@cubby/schemas/search";
export { HighlightMatch };

export function searchHitContext(item: SearchDestination): string | null {
  return (
    [...new Set([item.subtitle, ...item.facts].filter(Boolean))].join(" · ") ||
    null
  );
}

export function getSearchResultRoute(item: SearchDestination) {
  const entity = item.entityKind;
  return {
    to: entities[entity].routes.detail,
    params: entityDetailParams(item.id),
    state: recordOpeningState(item.id, {
      title: item.title,
      context: searchHitContext(item),
      image: item.imageUrl ? { url: item.imageUrl } : undefined,
    }),
  };
}

/**
 * `typeHint` is whatever string the `SearchDocument` row was written with, NOT
 * a validated enum member — a row keeps its hint until it is reindexed, so
 * retired values outlive the enum. The location enum went 16 → 9 and left
 * `quarter-crate`, `crate`, `half-crate`, `tote-27gal`, `milk-crate`, and the
 * other tote sizes behind on live rows.
 *
 * The icon Records are deliberately exhaustive over the CURRENT enum, so
 * casting a stale hint into one (`hint as LocationType`) returns `undefined` —
 * and rendering `<undefined />` is React error #130, which takes down the whole
 * command menu. Searching "quarter" did exactly that. `noUncheckedIndexedAccess`
 * cannot catch it: a finite-key Record is not an index signature, so the lookup
 * types as `Icon`, and the `as` is what makes the claim false.
 *
 * Narrowing by membership keeps the Records exhaustive (their compile-time
 * guarantee is load-bearing) while letting an unrecognized hint fall through to
 * the entity's own icon. `find` returns the literal union, so there is no cast.
 */
function asLocationType(hint: string | null | undefined) {
  return locationTypeValues.find((value) => value === hint);
}

function SearchHitIcon({
  item,
  className = "size-4 shrink-0",
}: {
  item: SearchDestination;
  className?: string;
}) {
  const entity = item.entityKind;
  if (item.emoji)
    return (
      <RecordEmoji
        entity={item.entityKind}
        emoji={item.emoji}
        className={className}
      />
    );
  const locationType =
    item.entityKind === "location" ? asLocationType(item.typeHint) : undefined;
  if (locationType) {
    const Icon = getLocationIcon(locationType);
    return (
      // oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry
      <Icon
        className={className}
        style={{ color: getLocationTypeColor(locationType) }}
      />
    );
  }
  return <EntityIcon entity={entity} className={className} />;
}

const mediaVariants = {
  command: {
    tile: "size-8",
    icon: "size-4 shrink-0",
    size: 32,
  },
  list: { tile: "size-10", icon: "size-5 shrink-0", size: 40 },
  preview: { tile: "size-14", icon: "size-6 shrink-0", size: 56 },
  mobile: {
    tile: "size-11",
    icon: "size-5 shrink-0",
    size: 44,
  },
} as const;

export function SearchResultMedia({
  item,
  variant = "command",
}: {
  item: SearchDestination;
  variant?: keyof typeof mediaVariants;
}) {
  const media = mediaVariants[variant];
  const entity = item.entityKind;
  // Live-resolve the full layered ImageUrlSummary (with representations) via
  // the shared display-image collector, using the indexed imageUrl as an
  // immediate fallback while the coalesced batch resolves.
  const liveImage = useEntityDisplayImage({
    entityKind: entity,
    entityId: item.id,
  });
  const displayImage =
    liveImage ?? (item.imageUrl ? { url: item.imageUrl } : null);
  const iconFallback = (
    <IconTile
      size={variant === "mobile" || variant === "preview" ? "lg" : "md"}
      className={cn(
        media.tile,
        entities[entity]?.color.bg ?? "bg-muted/50",
        entities[entity]?.color.text,
      )}
    >
      <SearchHitIcon item={item} className={media.icon} />
    </IconTile>
  );
  return (
    <EntityIdentityMark
      entity={entity}
      id={item.id}
      name={item.title}
      emoji={item.emoji}
      displayImage={displayImage}
      pixels={media.size}
      fallback={iconFallback}
      preview={variant === "preview"}
      className="rounded-sm"
    />
  );
}

/**
 * How a hit was found, in the user's words. Exported because the pickers label
 * their semantic-fallback group with the same word the search results use —
 * "Related" meaning the same thing in both places is the whole point.
 */
export const matchKindLabel = {
  exact: "Exact match",
  prefix: "Starts with",
  text: "Text match",
  fuzzy: "Possible typo",
  semantic: "Related",
} as const;
export function getSearchMatchText(item: SearchHit): string {
  if (item.matchField === "imageCaption") return "Photo caption";
  return (
    item.matchReason ||
    `${matchKindLabel[item.matchKind]} in ${item.matchField}`
  );
}

export function SearchMatchOrigin({ hit }: { hit: SearchHit }) {
  const label =
    hit.matchKind === "fuzzy"
      ? "Fuzzy"
      : hit.matchField === "imageCaption"
        ? "Photo text"
        : hit.matchKind === "semantic"
          ? "Related"
          : null;
  return label ? (
    <span className="ms-1 rounded-sm bg-muted px-1 text-xs text-muted-foreground">
      {label}
    </span>
  ) : null;
}

export function getSearchMatchSnippet(
  hit: SearchHit,
  labelField = false,
): string | null {
  if (!hit.matchSnippet) return null;
  if (hit.matchField === "imageCaption")
    return labelField
      ? `Photo caption: ${hit.matchSnippet}`
      : `Photo caption · ${hit.matchSnippet}`;
  if (hit.matchField !== "body") return null;
  return labelField ? `Body: ${hit.matchSnippet}` : hit.matchSnippet;
}

/** Render a ts_headline snippet using `<<...>>` delimiters safely as React nodes. */
export function MatchSnippet({ snippet }: { snippet: string }) {
  const parts = snippet.split(/<<([^>]+)>>/gu);
  const segments: { key: string; part: string; match: boolean }[] = [];
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    segments.push({ key: `${offset}:${part}`, part, match: index % 2 === 1 });
    offset += part.length;
  }
  return (
    <>
      {segments.map((segment) =>
        segment.match ? (
          <mark
            key={segment.key}
            className="rounded-[2px] bg-primary/15 px-0.5 text-foreground"
          >
            {segment.part}
          </mark>
        ) : (
          segment.part
        ),
      )}
    </>
  );
}

/** Strip `<<...>>` ts_headline markers for plain-text consumers like pickers. */
export function stripMatchMarkers(snippet: string): string {
  return snippet.replace(/<<([^>]+)>>/gu, "$1");
}

/** Humanize kebab-case plant/category slugs when reading unbackfilled subtitles. */
export function formatSearchContextText(text: string): string {
  return text
    .split(" · ")
    .map((segment) =>
      /^[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(segment.trim())
        ? segment
            .trim()
            .split("-")
            .map((word) => word.charAt(0).toLocaleUpperCase() + word.slice(1))
            .join(" ")
        : segment,
    )
    .join(" · ");
}
