import type { Entity } from "@cubby/schemas/entity";
import {
  detailBreadcrumbSchema,
  type DetailBreadcrumb,
} from "@cubby/schemas/entity-detail-summary";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { z } from "zod";

import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import type { Database } from "~/server/db";
import { loadKernelScaffoldLookup } from "~/server/entity-kernel/scaffold-loader";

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
  const kernelScaffold = await loadKernelScaffoldLookup();
  if (field.reference === null) {
    const load = kernelScaffold(entity)?.breadcrumb?.value;
    return load && field.readKey !== null
      ? load(db, readRecordField(item, field.readKey, z.unknown()))
      : [];
  }
  const [target] = readDisplayReferenceField(item, field)?.items ?? [];
  if (target === undefined) return [];
  const load = kernelScaffold(field.reference.entity)?.breadcrumb?.reference;
  if (load) return load(db, target.id);
  return [
    {
      entity: field.reference.entity,
      id: target.id,
      name: target.name ?? target.id,
    },
  ];
}
