import type { Entity } from "@cubby/schemas/entity";
import {
  detailBreadcrumbSchema,
  type DetailBreadcrumb,
} from "@cubby/schemas/entity-detail-summary";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityMembership } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { z } from "zod";

import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import type { Database } from "~/server/db";
import { ENTITY_KERNEL_ENTITIES } from "~/server/entity-kernel/contracts";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";

const kernel = entityMembership(ENTITY_KERNEL_ENTITIES);

/**
 * The detail read's `breadcrumb`, projected from the declared
 * `hero.breadcrumb` field. Repository hooks can expand a reference or value
 * into multiple rungs. Without a hook a reference supplies one rung.
 */
export async function detailBreadcrumb<TRecord extends object>(
  db: Database,
  entity: Entity,
  item: TRecord,
): Promise<DetailBreadcrumb | undefined> {
  const key = entitySummary[entity].detail.hero.breadcrumb;
  if (key === null) return undefined;
  const projected = readRecordField(
    item,
    "breadcrumb",
    detailBreadcrumbSchema.optional(),
  );
  if (projected !== undefined) return projected;
  const field = entityFieldModels[entity].fields.find(
    (candidate) => candidate.key === key,
  );
  if (field === undefined) return [];
  if (field.reference === null) {
    if (!kernel.has(entity)) return [];
    const load = (await loadEntityScaffold(entity)).breadcrumb?.value;
    return load && field.readKey !== null
      ? load(db, readRecordField(item, field.readKey, z.unknown()))
      : [];
  }
  const [target] = readDisplayReferenceField(item, field)?.items ?? [];
  if (target === undefined) return [];
  const owner = field.reference.entity;
  const load = kernel.has(owner)
    ? (await loadEntityScaffold(owner)).breadcrumb?.reference
    : undefined;
  if (load) return load(db, target.id);
  return [
    {
      entity: field.reference.entity,
      id: target.id,
      name: target.name ?? target.id,
    },
  ];
}
