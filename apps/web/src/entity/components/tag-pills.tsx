import type { Entity } from "@cubby/schemas/entity";
import { tagFilterEntity } from "@cubby/schemas/filter-options";

import { ChipCluster } from "~/ui/domain/chip-cluster";
import { Badge } from "~/ui/primitives/badge";
import { Row } from "~/ui/surfaces/row";

import {
  entities,
  entityPluralLabel,
  isBrowserRoutedEntity,
} from "../entities";
import { EntityFilterLink } from "./entity-ref-link";

/**
 * Shared pill presentation for `tags` fields across tables, shelf cards, and
 * detail views. Entities registered in `tagFilterEntity` render clickable
 * outline badges that filter their own list route; other entities render plain
 * outline badges.
 */
export function TagPills({
  tags,
  entity,
  surface = "list",
}: {
  tags: readonly string[];
  entity?: Entity;
  surface?: "list" | "detail";
}) {
  const filterRoute =
    entity &&
    isBrowserRoutedEntity(entity) &&
    tagFilterEntity.safeParse(entity).success
      ? {
          to: entities[entity].routes.list,
          plural: entityPluralLabel(entity).toLocaleLowerCase(),
        }
      : null;

  const renderPill = (tag: string) => {
    const badge = (
      <Badge variant="outline" className="max-w-full min-w-0 shrink">
        <span className="min-w-0 truncate">{tag}</span>
      </Badge>
    );
    if (!filterRoute) return badge;
    return (
      <EntityFilterLink
        to={filterRoute.to}
        search={{ tags: tag }}
        label={`Show all ${filterRoute.plural} tagged ${tag}`}
        display="value"
        className="max-w-full min-w-0 no-underline"
      >
        {badge}
      </EntityFilterLink>
    );
  };

  if (surface === "detail") {
    return (
      <Row gap="xs" wrap justify="end">
        {tags.map((tag) => (
          <span key={tag} className="inline-flex max-w-full min-w-0">
            {renderPill(tag)}
          </span>
        ))}
      </Row>
    );
  }

  return (
    <ChipCluster
      lines={1}
      limit={2}
      items={tags.map((tag) => ({
        key: tag,
        label: tag,
        node: renderPill(tag),
      }))}
    />
  );
}
