import { classificationFieldDependencies } from "@cubby/schemas/classification-field-policy";
import type { Entity } from "@cubby/schemas/entity";
import {
  entityFieldAssignmentKeys,
  entityFieldEnvelopeDependencies,
  entityFieldEnvelopeKeys,
  entityFieldModels,
} from "@cubby/schemas/entity-fields";

import { storedDerived } from "~/server/db/derived-declarations";
import type { ListProjection } from "~/server/generic/list/repo/list-contracts";

/** One request's field dependencies, independent of database execution. */
export type ReadDemand = Readonly<{
  projection: ListProjection;
  envelope: readonly string[];
  facts: Readonly<{
    stored: readonly string[];
    assignments: readonly string[];
  }> | null;
}>;

const envelopeKeys: Partial<Record<Entity, readonly string[]>> =
  entityFieldEnvelopeKeys;
const envelopeDependencies: Partial<
  Record<Entity, Readonly<Partial<Record<string, readonly string[]>>>>
> = entityFieldEnvelopeDependencies;
const declaredAssignmentKeys: Partial<Record<Entity, readonly string[]>> =
  entityFieldAssignmentKeys;

/** Projector and classification dependencies share the manifest's field owner. */
export function compileReadDemand(
  entity: Entity,
  requested?: ListProjection,
  available: ListProjection = [],
): ReadDemand {
  const governed = envelopeKeys[entity] ?? [];
  const dependencies = envelopeDependencies[entity] ?? {};
  const model = entityFieldModels[entity];
  const fields = new Map<string, (typeof model.fields)[number]>(
    model.fields.map((field) => [field.key, field]),
  );
  const projection = new Set(requested ?? governed);
  const supported = new Set(available);
  const keys = new Set<string>(
    governed.filter((key) => {
      const field = fields.get(key);
      return (
        projection.has(key) ||
        (field?.readKey != null && projection.has(field.readKey))
      );
    }),
  );
  for (const key of keys) {
    for (const dependency of [
      ...(dependencies[key] ?? []),
      ...classificationFieldDependencies(entity, key),
    ]) {
      if (governed.includes(dependency)) keys.add(dependency);
      if (supported.has(dependency)) projection.add(dependency);
    }
  }
  if (!keys.size)
    return { projection: [...projection], envelope: [], facts: null };
  const assignments = new Set<string>();
  const stored = new Set<string>();
  const assignmentKeys = declaredAssignmentKeys[entity] ?? [];
  const envelope: string[] = [];
  for (const key of keys) {
    const field = fields.get(key);
    if (!field)
      throw new Error(`Missing declared envelope field: ${entity}.${key}`);
    if (
      (field.resolution || field.explanation?.evidence?.kind === "price") &&
      supported.has("fieldResolutions")
    )
      projection.add("fieldResolutions");
    const readKey = field.readKey ?? key;
    envelope.push(readKey);
    if (supported.has(readKey)) projection.add(readKey);
    if (assignmentKeys.includes(key)) assignments.add(key);
    for (const dependency of [
      ...Object.keys(field.resolution?.none ?? {}),
      ...classificationFieldDependencies(entity, key),
    ])
      assignments.add(dependency);
    for (const source of [key, field.readKey, field.storedKey]) {
      const declaration = source ? storedDerived(entity, source) : undefined;
      // Other own-table values come from the row or its live resolver, not a publication.
      if (
        source &&
        declaration &&
        (declaration.publishes === "derivedValue" ||
          declaration.recordSource !== null ||
          declaration.snapshotSource !== undefined)
      )
        stored.add(source);
    }
  }
  return {
    projection: [...projection],
    envelope,
    facts: {
      stored: [...stored],
      assignments: [...assignments],
    },
  };
}
