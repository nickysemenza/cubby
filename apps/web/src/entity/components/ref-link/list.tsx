import { useMemo } from "react";

import {
  entityDisplayImageKey,
  useEntityDisplayImageMap,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { EmptyState } from "~/ui/primitives/empty-state";
import { NoneValue } from "~/ui/primitives/none-value";
import { Stack } from "~/ui/surfaces/stack";

import type { InlineRefLinkProps } from "./inline";
import { InlineRefLink } from "./inline";

type ListRefLinkProps = {
  /** Compact mode: truncates long names with max-width */
  compact?: boolean;
  /** Maximum items to show before truncating with "+N more". undefined = show all */
  maxItems?: number;
  /** Resolve missing images here. Table cells set this false because the table
   * owner already batches every visible row into one canonical request. */
  resolveImages?: boolean;
} & (
  | { entity: "ingredient"; items?: { name: string; id: string }[] }
  | {
      entity: "product";
      items?: Extract<InlineRefLinkProps, { entity: "product" }>["data"][];
    }
  | { entity: "recipe"; items?: { name: string; id: string }[] }
  | {
      entity: "location";
      items?: Extract<InlineRefLinkProps, { entity: "location" }>["data"][];
    }
  | {
      entity: "usda-food";
      items?: { foodInfo: { description: string | null }; fdc_id: number }[];
    }
);

export function ListRefLink(props: ListRefLinkProps) {
  const { items, compact, maxItems, resolveImages = true } = props;

  const refs = useMemo(
    () =>
      props.entity === "usda-food"
        ? []
        : (props.items ?? []).map((item) => ({
            entityKind: props.entity,
            entityId: item.id,
          })),
    [props.entity, props.items],
  );
  const inheritedImages = useEntityDisplayImageMap(refs);
  const images = useEntityDisplayImages(
    resolveImages ? refs : [],
    inheritedImages,
  );

  if (!items || items.length === 0) {
    if (compact) {
      return <NoneValue />;
    }
    return <EmptyState size="inline">No items linked yet.</EmptyState>;
  }

  const getKey = (item: (typeof items)[number]) =>
    "id" in item ? item.id : item.fdc_id;

  // Dispatch on the DECLARED entity, with the shape check only as a guard.
  // Inferring the entity from shape is wrong here: a product row carries an
  // `fdc_id` key whenever it is USDA-linked, so shape-first dispatch rendered
  // every linked product on a USDA food page through the usda-food branch
  // (which reads `foodInfo`) and crashed the page.
  const renderItem = (item: (typeof items)[number]) => {
    const key = getKey(item);
    if (props.entity === "usda-food" && "fdc_id" in item)
      return (
        <InlineRefLink
          key={key}
          entity="usda-food"
          data={item}
          displayImage={null}
        />
      );
    if (props.entity !== "usda-food" && "name" in item) {
      const entity = props.entity;
      return (
        <InlineRefLink
          key={key}
          entity={entity}
          data={item}
          displayImage={
            images[
              entityDisplayImageKey({ entityKind: entity, entityId: item.id })
            ] ?? null
          }
        />
      );
    }
    throw new Error(`Unexpected ${props.entity} inline-link item shape`);
  };

  // maxItems truncates horizontally behind the cluster's "+N" popover.
  if (maxItems !== undefined) {
    return (
      <ChipCluster
        lines={1}
        limit={maxItems}
        className="gap-1"
        items={items.map((item) => ({
          key: String(getKey(item)),
          node: renderItem(item),
        }))}
      />
    );
  }

  // Default: show all items vertically (for detail pages)
  return (
    <Stack gap="xs">
      {items.map((item) => (
        <div key={getKey(item)}>{renderItem(item)}</div>
      ))}
    </Stack>
  );
}
