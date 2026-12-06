import { entityRefKey } from "@cubby/schemas/entity";
import type { EmbeddingReadiness } from "@cubby/schemas/relatedness";
import {
  searchableEntities,
  type SearchableEntity,
  type SearchableEntityRef,
} from "@cubby/schemas/search";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity, searchDocument } from "~/server/db/schema";
import {
  documentEmbeddingHash,
  joinEmbeddingBody,
  entityVectorId,
  parseEntityVectorId,
} from "~/server/generic/embedding/repo/semantic/hash";
import type { SemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import type {
  PhysicalVectorMatch,
  VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";

export interface EntityEmbeddingCandidate extends SearchableEntityRef {
  similarity: number;
  title: string;
  subtitle: string | null;
  body: string;
  imageText: string;
}

export interface SearchDocumentContext extends SearchableEntityRef {
  title: string;
  subtitle: string | null;
  body: string;
  imageText: string;
}

const CANDIDATE_BUDGET = 100;

/** Load live SearchDocument title/subtitle/body for a batch of entity refs. */
export async function readSearchDocumentContexts(
  db: Database,
  refs: readonly SearchableEntityRef[],
): Promise<Map<string, SearchDocumentContext>> {
  if (refs.length === 0) return new Map();
  const unique = [
    ...new Map(
      refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
    ).values(),
  ];
  const values = sql.join(
    unique.map((ref) => sql`(${ref.entityKind}::text, ${ref.entityId}::uuid)`),
    sql`, `,
  );
  const rows = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
    title: string;
    subtitle: string | null;
    body: string;
    imageText: string;
  }>(sql`
    WITH refs("entityKind", "entityId") AS (VALUES ${values})
    SELECT sd."entityKind", sd."entityId"::text AS "entityId",
      sd.title, sd.subtitle, sd.body, sd."imageText"
    FROM refs
    JOIN "SearchDocument" sd
      ON sd."entityKind" = refs."entityKind"
      AND sd."entityId" = refs."entityId"
      AND ${notDeleted("sd")}
    JOIN "Entity" e
      ON e.id = sd."entityId"
      AND e.kind = sd."entityKind"
      AND ${notDeleted("e")}
  `);
  return new Map(
    rows.rows.map((row) => [
      entityRefKey(row.entityKind, row.entityId),
      {
        entityKind: row.entityKind,
        entityId: row.entityId,
        title: row.title,
        subtitle: row.subtitle,
        body: row.body,
        imageText: row.imageText,
      },
    ]),
  );
}

async function resolveLiveMatches(
  db: Database,
  raw: readonly PhysicalVectorMatch[],
  kinds: readonly SearchableEntity[],
  limit: number,
  seed?: SearchableEntityRef,
  minSimilarity?: number,
): Promise<EntityEmbeddingCandidate[]> {
  const parsed: Array<{ ref: SearchableEntityRef; similarity: number }> = [];
  const allowed = new Set<SearchableEntity>(kinds);
  const seen = new Set<string>();
  for (const match of raw) {
    if (minSimilarity !== undefined && match.similarity < minSimilarity)
      continue;
    const ref = parseEntityVectorId(match.id);
    if (!ref || !allowed.has(ref.entityKind)) continue;
    if (
      seed &&
      ref.entityKind === seed.entityKind &&
      ref.entityId === seed.entityId
    )
      continue;
    const key = entityRefKey(ref.entityKind, ref.entityId);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ ref, similarity: match.similarity });
  }
  if (parsed.length === 0) return [];
  const liveByKey = await readSearchDocumentContexts(
    db,
    parsed.map((item) => item.ref),
  );
  const candidates: EntityEmbeddingCandidate[] = [];
  for (const { ref, similarity } of parsed) {
    const doc = liveByKey.get(entityRefKey(ref.entityKind, ref.entityId));
    if (!doc) continue;
    candidates.push({ ...doc, similarity });
    if (candidates.length >= limit) break;
  }
  return candidates;
}

/** Single-row SearchDocument readiness check for one entity ref. */
export async function getEntityEmbeddingReadiness(
  db: Database,
  ref: SearchableEntityRef,
  config: SemanticEmbeddingConfig,
): Promise<Exclude<EmbeddingReadiness, "unavailable">> {
  const [row] = await getDb(db)
    .select({
      title: searchDocument.title,
      body: searchDocument.body,
      imageText: searchDocument.imageText,
      embeddingTextHash: searchDocument.embeddingTextHash,
      embeddedTextHash: searchDocument.embeddedTextHash,
    })
    .from(searchDocument)
    .innerJoin(
      entityIdentity,
      and(
        eq(entityIdentity.id, searchDocument.entityId),
        eq(entityIdentity.kind, searchDocument.entityKind),
      ),
    )
    .where(
      and(
        eq(searchDocument.entityKind, ref.entityKind),
        eq(searchDocument.entityId, ref.entityId),
        isNull(searchDocument.deletedAt),
        isNull(entityIdentity.deletedAt),
      ),
    )
    .limit(1);
  if (!row || !row.embeddedTextHash) return "uncomputed";
  const expected =
    row.embeddingTextHash ??
    (await documentEmbeddingHash({
      title: row.title,
      text: joinEmbeddingBody(row.body, row.imageText),
      model: config.model,
      dimensions: config.dimensions,
    }));
  return row.embeddedTextHash === expected ? "ready" : "stale";
}

/** One fixed-budget ANN query filtered against live SearchDocument rows. */
export async function findSemanticEntityCandidates(
  db: Database,
  vectorStore: VectorStorePort,
  query: number[],
  options: {
    entityKinds?: SearchableEntity[];
    limit: number;
  },
): Promise<{ candidates: EntityEmbeddingCandidate[] }> {
  const kinds = options.entityKinds?.length
    ? options.entityKinds
    : [...searchableEntities];
  const raw = await vectorStore.query(query, {
    entityKinds: kinds,
    topK: Math.min(CANDIDATE_BUDGET, Math.max(options.limit * 4, 24)),
  });
  return {
    candidates: await resolveLiveMatches(db, raw, kinds, options.limit),
  };
}

/** Query Vectorize by the seed's deterministic ID and filter against live SearchDocument rows. */
export async function findSimilarEntities(
  db: Database,
  vectorStore: VectorStorePort,
  seed: SearchableEntityRef,
  options: {
    targetType: SearchableEntity;
    limit: number;
    minSimilarity?: number;
  },
): Promise<{ candidates: EntityEmbeddingCandidate[] }> {
  const raw = await vectorStore.queryById(
    entityVectorId(seed.entityKind, seed.entityId),
    {
      entityKinds: [options.targetType],
      topK: Math.min(CANDIDATE_BUDGET, Math.max(options.limit * 4, 24)),
    },
  );
  return {
    candidates: await resolveLiveMatches(
      db,
      raw,
      [options.targetType],
      options.limit,
      seed,
      options.minSimilarity,
    ),
  };
}
