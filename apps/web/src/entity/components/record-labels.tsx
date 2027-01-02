import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import { useMemo } from "react";

import { useEntityOptions } from "~/entity/hooks/use-entity-options";

import { RecordEmoji } from "./record-emoji";

/**
 * An aggregate bucket's label led by its record's mark. A bucket that names
 * no `entity` record (Uncategorized, Irregular) keeps the mark's width so a
 * column of labels stays aligned; a null `entity` axis draws no mark.
 */
export function RecordBucketLabel({
  entity,
  id,
  emoji,
  size = 14,
  children,
}: {
  entity: ShortcodeEntity | null;
  id: string;
  emoji: string | null | undefined;
  size?: number;
  children: React.ReactNode;
}) {
  if (!entity) return <>{children}</>;
  const record = shortcodeSchema(entity).safeParse(id).success;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {record ? (
        <RecordEmoji entity={entity} emoji={emoji} size={size} />
      ) : (
        <span
          aria-hidden="true"
          className="shrink-0"
          style={{ width: size, height: size }}
        />
      )}
      <span
        className="min-w-0 truncate"
        title={typeof children === "string" ? children : undefined}
      >
        {children}
      </span>
    </span>
  );
}

/** Shared identity roster keyed by shortcode. */
export function useRecordEmojiById(
  entity: ShortcodeEntity,
  options: { enabled?: boolean } = {},
) {
  const { items, isLoading } = useEntityOptions(entity, {
    include: ["emoji"],
    enabled: options.enabled,
  });
  const emojiById = useMemo(
    () => new Map(items.map((item) => [item.id, item.emoji ?? null])),
    [items],
  );
  return { emojiById, isLoading };
}

type RecordChartIdentity = {
  name: string;
  emoji: string | null | undefined;
};

/** Shared HTML label for chart tooltips and other visualization chrome. */
export function RecordChartLabel({
  entity,
  identity,
}: {
  entity: ShortcodeEntity;
  identity: RecordChartIdentity;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <RecordEmoji entity={entity} emoji={identity.emoji} size={12} />
      <span className="truncate" title={identity.name}>
        {identity.name}
      </span>
    </span>
  );
}
