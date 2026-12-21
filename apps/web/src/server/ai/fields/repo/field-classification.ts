/**
 * Reuses the shared classification policy evaluator for stored table rows,
 * where reference classifiers hold UUIDs rather than public shortcodes.
 */
import {
  classificationReference,
  declaredClassificationPolicies,
  declaredPoliciesGoverning,
} from "@cubby/schemas/classification-field-policy";
import { type ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityIdSchema, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import {
  prepareSuggestionClassification,
  type SuggestionClassification,
} from "~/domains/spending-category/server/repo/classification-field-policy";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { ShortcodeTable } from "~/server/generic/shortcode/repo/shortcode-tables";

import type { FieldsRow } from "./plan";

function basisStringValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return String(value);
  return JSON.stringify(value);
}

/** Stored row columns needed to evaluate declared classification policies on `field`. */
export function classificationColumnsFor(
  entity: string,
  field: string,
): string[] {
  const columns = new Set<string>();
  for (const id of declaredPoliciesGoverning(entity, field)) {
    const policy = declaredClassificationPolicies[id];
    const reference = classificationReference(id);
    columns.add(reference ?? policy.column);
  }
  return [...columns];
}

async function resolveLiveShortcodeById(
  db: Database,
  entity: ShortcodeEntity,
  rawId: unknown,
): Promise<string | null> {
  const parsed = entityIdSchema(entity).safeParse(rawId);
  if (!parsed.success) return null;
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const [row] = await repositoryQueries(db)
    .select({ shortcode: table.shortcode })
    .from(table)
    .where(and(eq(table.id, parsed.data), notDeleted(table)))
    .limit(1);
  return row ? parseShortcodeFor(entity, String(row.shortcode)) : null;
}

/**
 * Memoized classification gate for one stored record. Reference shortcodes
 * and effective classifier values are resolved at most once across all fields
 * checked for the same row (e.g. `ingredientId` and `growsPlantId` in one job).
 */
export function createRowClassificationGate(
  db: Database,
  entity: ShortcodeEntity,
  row: FieldsRow,
): (field: string) => Promise<boolean> {
  let classification: Promise<SuggestionClassification> | null = null;
  const refShortcodes = new Map<string, Promise<string | null>>();

  const getClassification = () => {
    classification ??= prepareSuggestionClassification(db);
    return classification;
  };

  const getRefShortcode = (owner: ShortcodeEntity, reference: string) => {
    const rawId = row[reference];
    if (rawId === null || rawId === undefined || rawId === "")
      return Promise.resolve(null);
    const cacheKey = `${owner}:${reference}`;
    let pending = refShortcodes.get(cacheKey);
    if (!pending) {
      pending = resolveLiveShortcodeById(db, owner, rawId);
      refShortcodes.set(cacheKey, pending);
    }
    return pending;
  };

  return async (field: string) => {
    const policies = declaredPoliciesGoverning(entity, field);
    if (policies.length === 0) return true;
    const basis: Record<string, string | null> = {};
    for (const id of policies) {
      const policy = declaredClassificationPolicies[id];
      const reference = classificationReference(id);
      if (reference === null) {
        const rootKey = policy.readPath.split(".")[0] ?? policy.column;
        basis[rootKey] = basisStringValue(row[policy.column] ?? row[rootKey]);
        continue;
      }
      basis[reference] = await getRefShortcode(policy.owner, reference);
    }
    const admits = await getClassification();
    return admits({ entity, field, basis });
  };
}

/** Single-field convenience wrapper for stored row classification checks. */
export function isFieldAllowedForRow(
  db: Database,
  entity: ShortcodeEntity,
  row: FieldsRow,
  field: string,
): Promise<boolean> {
  return createRowClassificationGate(db, entity, row)(field);
}
