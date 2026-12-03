import type { ProductId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import type { Database } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  entityExternalId,
  image,
  product,
  suggestionTable,
} from "~/server/db/schema";
import { loadSelectedDescriptions } from "~/server/domains/image/repo/image-description-selection";
import { loadProductIdentifierClaims } from "~/server/domains/product/repo/product-identity-claims";
import { createAppError } from "~/server/errors/app-error";
import { canonicalJson } from "~/server/lib/canonical-json";

/**
 * Identity fingerprints in the exact shape retained `product_pair` rows
 * stored, so a recorded conflict can be compared with the current Products.
 */
async function productIdentityFingerprints(
  db: Database,
  ids: readonly ProductId[],
) {
  const client = getDb(db);
  const result = new Map<ProductId, string>();
  const unique = [...new Set(ids)];
  if (!unique.length) return result;
  // Sequential: a transaction handle runs one statement at a time.
  const rows = await client
    .select({
      id: product.id,
      name: product.name,
      brandId: product.brandId,
      brandName: productBrandNameSql(product.brandId),
      model: product.model,
      aliases: product.aliases,
    })
    .from(product)
    .where(and(inArray(product.id, unique), notDeleted(product)));
  if (!rows.length) return result;
  const live = rows.map((row) => row.id);
  const identifierRows = await client
    .select({
      entityId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      value: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityKind, "product"),
        inArray(entityExternalId.entityId, live),
        notDeleted(entityExternalId),
      ),
    )
    .orderBy(
      entityExternalId.source,
      entityExternalId.kind,
      entityExternalId.externalId,
    );
  const photoRows = await client
    .select({
      entityId: entityAttachment.entityId,
      id: image.id,
      shortcode: image.shortcode,
      hash: image.sha256,
      purpose: entityAttachment.purpose,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        eq(entityAttachment.entityKind, "product"),
        inArray(entityAttachment.entityId, live),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    )
    .orderBy(image.id);
  const descriptions = await loadSelectedDescriptions(db, [
    ...new Set(photoRows.map((row) => row.shortcode)),
  ]);
  const claims = await loadProductIdentifierClaims(db, live);
  const identifiersByProduct = groupBy(identifierRows, (row) => row.entityId);
  const photosByProduct = groupBy(photoRows, (row) => row.entityId);
  const claimsByProduct = groupBy(claims, (row) => row.productId);
  for (const row of rows) {
    const snapshot = z.json().parse({
      ...row,
      identifiers: (identifiersByProduct[row.id] ?? []).map(
        ({ source, kind, value }) => ({ source, kind, value }),
      ),
      claims: claimsByProduct[row.id] ?? [],
      photos: (photosByProduct[row.id] ?? []).map(
        ({ id, hash, purpose, shortcode }) => ({
          id,
          hash,
          purpose,
          description: descriptions.get(shortcode) ?? null,
        }),
      ),
    });
    result.set(row.id, await sha256Hex(canonicalJson(snapshot)));
  }
  return result;
}

const pairFingerprint = (fingerprints: readonly [string, string]) =>
  sha256Hex(canonicalJson([...fingerprints].sort()));

/** @internal The current identity fingerprint of a Product pair, as retained rows store it. */
export async function productPairIdentityFingerprint(
  db: Database,
  ids: readonly [ProductId, ProductId],
) {
  const fingerprints = await productIdentityFingerprints(db, ids);
  const [first, second] = ids.map((id) => fingerprints.get(id));
  return first && second ? pairFingerprint([first, second]) : null;
}

// Decoder for retained Suggestion JSON only; these receipts confer no current authority.
const variantLiteral = z.object({
  productId: z.uuid(),
  sourceId: z.uuid(),
  field: z.literal("name"),
  valueFingerprint: z.string(),
  quote: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  value: z.string().min(1),
  binding: z.enum(["unambiguous", "selected_variant"]),
  selectedVariant: z.string().nullable(),
});
const retainedConflictEvidence = z
  .object({
    conflict: z.boolean().optional(),
    signals: z
      .object({
        conflictLineage: z.array(z.uuid()).optional(),
        variantEvidence: z
          .object({
            dimensions: z
              .array(
                z
                  .object({
                    dimension: z.enum(["color", "size", "pack"]),
                    first: variantLiteral.nullable(),
                    second: variantLiteral.nullable(),
                    relation: z.enum(["same", "different", "unknown"]),
                  })
                  .passthrough(),
              )
              .length(3),
          })
          .passthrough()
          .optional()
          .catch(undefined),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const pairKey = (first: ProductId, second: ProductId) =>
  [first, second].sort().join("|");

/**
 * Retained `product_pair` rows record reviewed variant contradictions. A merge
 * refuses every combined pair, loser–loser included, whose recorded conflict
 * (direct, by repointed target, or through its lineage) still carries the
 * pair's current identity fingerprint; changed identity inputs release it.
 * Call after the Product and identifier parent locks.
 */
export async function assertNoRecordedVariantConflict(
  db: Database,
  ids: readonly ProductId[],
) {
  const sorted = [...new Set(ids)].sort();
  const pairs = sorted.flatMap((first, index) =>
    sorted.slice(index + 1).map((second) => [first, second] as const),
  );
  if (!pairs.length) return;
  const keys = pairs.map(([first, second]) => pairKey(first, second));
  const subjectKey = sql<string>`least(${suggestionTable.subject}->>'recordId', ${suggestionTable.subject}->>'otherId') || '|' || greatest(${suggestionTable.subject}->>'recordId', ${suggestionTable.subject}->>'otherId')`;
  const stateKey = sql<string>`least(${suggestionTable.recordId}::text, ${suggestionTable.data}->>'otherId') || '|' || greatest(${suggestionTable.recordId}::text, ${suggestionTable.data}->>'otherId')`;
  const historyQuery = getDb(db)
    .select({
      id: suggestionTable.id,
      evidence: suggestionTable.evidence,
      fingerprint: suggestionTable.fingerprint,
      subjectKey: subjectKey.as("subjectKey"),
      stateKey: stateKey.as("stateKey"),
    })
    .from(suggestionTable)
    .where(
      and(
        // Retired family: the typed column no longer names it.
        sql`${suggestionTable.family} = ${"product_pair"}`,
        sql`(${inArray(subjectKey, keys)} OR ${inArray(stateKey, keys)})`,
      ),
    )
    .orderBy(desc(suggestionTable.createdAt), desc(suggestionTable.id));
  const rows = z
    .object({
      rows: z.array(
        z.object({
          id: z.string(),
          evidence: z.json(),
          fingerprint: z.string().nullable(),
          subjectKey: z.string().nullable(),
          stateKey: z.string().nullable(),
        }),
      ),
    })
    .parse(
      await getDb(db).execute(sql`
    WITH history AS MATERIALIZED (${historyQuery}), ancestors AS (
      SELECT DISTINCT jsonb_array_elements_text(CASE WHEN jsonb_typeof(evidence->'signals'->'conflictLineage') = 'array' THEN evidence->'signals'->'conflictLineage' ELSE '[]'::jsonb END) AS id FROM history
    ) SELECT * FROM history
    UNION ALL SELECT s.id, s.evidence, s.fingerprint, NULL::text AS "subjectKey", NULL::text AS "stateKey" FROM "Suggestion" s JOIN ancestors p ON s.id::text = p.id
    WHERE s.family = ${"product_pair"} AND NOT EXISTS (SELECT 1 FROM history h WHERE h.id = s.id)
  `),
    ).rows;
  if (!rows.length) return;
  const rowsById = new Map(
    rows.map((row) => [
      row.id,
      { ...row, evidence: retainedConflictEvidence.safeParse(row.evidence) },
    ]),
  );
  const recordsConflict = (id: string) => {
    const evidence = rowsById.get(id)?.evidence.data;
    return (
      evidence?.conflict === true ||
      (evidence?.signals?.variantEvidence?.dimensions.some(
        (dimension) => dimension.relation === "different",
      ) ??
        false)
    );
  };
  const guarded = pairs.flatMap((pair) => {
    const key = pairKey(...pair);
    const direct = rows.filter(
      (row) => row.subjectKey === key || row.stateKey === key,
    );
    const conflicts = [
      ...new Set([
        ...direct.map((row) => row.id),
        ...direct.flatMap(
          (row) =>
            rowsById.get(row.id)?.evidence.data?.signals?.conflictLineage ?? [],
        ),
      ]),
    ].filter(recordsConflict);
    return conflicts.length ? [{ pair, conflicts }] : [];
  });
  if (!guarded.length) return;
  const fingerprints = await productIdentityFingerprints(
    db,
    guarded.flatMap(({ pair }) => pair),
  );
  for (const { pair, conflicts } of guarded) {
    const [first, second] = pair.map((id) => fingerprints.get(id));
    if (!first || !second)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Product identity evidence is unavailable for merge targets",
      );
    const current = await pairFingerprint([first, second]);
    if (conflicts.some((id) => rowsById.get(id)?.fingerprint === current))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Recorded variant conflict prevents Product merging until the Products' identity changes",
      );
  }
}
