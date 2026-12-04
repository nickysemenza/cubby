import type { Entity } from "@cubby/schemas/entity";
import type { RelatedPreviewGroup } from "@cubby/schemas/related-view";
import { Link } from "@tanstack/react-router";
import { useCallback, useSyncExternalStore } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ChipCluster } from "~/ui/records/chip-cluster";
import { NoneValue } from "~/ui/text/none-value";

const viewAllClass =
  "text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground";

export type RelatedPreviewSnapshot = RelatedPreviewGroup | Error | "loading";

export function createRelatedPreviewStore(
  initial: ReadonlyMap<string, RelatedPreviewSnapshot>,
) {
  let snapshots = initial;
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (key: string) => snapshots.get(key),
    subscribe(key: string, listener: () => void) {
      let subscribers = listeners.get(key);
      if (!subscribers) {
        subscribers = new Set();
        listeners.set(key, subscribers);
      }
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) listeners.delete(key);
      };
    },
    publish(next: ReadonlyMap<string, RelatedPreviewSnapshot>) {
      const previous = snapshots;
      snapshots = next;
      for (const [key, subscribers] of listeners) {
        if (previous.get(key) === next.get(key)) continue;
        for (const listener of subscribers) listener();
      }
    },
  };
}

export type RelatedPreviewStore = ReturnType<typeof createRelatedPreviewStore>;

export function RelatedPreviewCell({
  store,
  previewKey,
  source,
  relationship,
  listHref,
}: {
  store: RelatedPreviewStore;
  previewKey: string;
  source: Entity;
  relationship?: string;
  /** The target's list filtered to this row; otherwise "View all" opens Connections. */
  listHref?: string;
}) {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(previewKey, listener),
    [store, previewKey],
  );
  const getSnapshot = () => store.get(previewKey);
  const group = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (group === "loading") {
    return <span className="text-muted-foreground">…</span>;
  }
  if (group instanceof Error)
    return <span className="text-destructive">{group.message}</span>;
  if (!group || group.totalCount === 0) return <NoneValue />;
  // Wraps to two short lines and counts the rest, like every chip list.
  return (
    <ChipCluster
      more={group.totalCount - group.items.length}
      trailing={
        relationship && listHref ? (
          <a
            href={listHref}
            className={viewAllClass}
            aria-label={`View all ${group.totalCount} related records`}
            onClick={(event) => event.stopPropagation()}
          >
            View all
          </a>
        ) : relationship ? (
          <Link
            to="/connections"
            search={{
              source,
              id: group.sourceId,
              view: `relation:${relationship}`,
            }}
            className={viewAllClass}
            aria-label={`View all ${group.totalCount} related records`}
            onClick={(event) => event.stopPropagation()}
          >
            View all
          </Link>
        ) : undefined
      }
      items={group.items.map((item) => ({
        key: `${item.entity}:${item.id}`,
        label: item.label,
        node: (
          <EntityRefLink
            entity={item.entity}
            id={item.id}
            name={item.label}
            displayImage={item.displayImage}
          />
        ),
      }))}
    />
  );
}
