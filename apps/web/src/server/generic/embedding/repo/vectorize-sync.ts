import { embeddingArtifactState } from "@cubby/schemas/derived-refresh";
import { askState } from "@cubby/schemas/kernel/machinery";
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { normalizeSearchTextSql } from "~/server/db/computed/search-normalization";
import type { Database } from "~/server/db/database";
import { vectorCleanupPendingSql } from "~/server/db/entity-embedding-predicates";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityEmbedding, searchDocument } from "~/server/db/retained-tables";
import { passRoutineSql, passUnpromotedSql } from "~/server/kernel/pass-timing";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";

type Document = typeof searchDocument.$inferSelect;
type Artifact = typeof entityEmbedding.$inferSelect;
type Config = Pick<Artifact, "provider" | "model" | "dimensions">;

export function vectorDocumentForIdentity(sourceHash?: SQL) {
  return and(
    eq(searchDocument.entityId, entityIdentity.id),
    eq(searchDocument.entityKind, entityIdentity.kind),
    sourceHash && eq(searchDocument.sourceHash, sourceHash),
    notDeleted(searchDocument),
  )!;
}

export function matchingSelectedVector(config: Config) {
  return and(
    eq(entityEmbedding.entityKind, searchDocument.entityKind),
    eq(entityEmbedding.entityId, searchDocument.entityId),
    eq(entityEmbedding.provider, config.provider),
    eq(entityEmbedding.model, config.model),
    eq(entityEmbedding.dimensions, config.dimensions),
    eq(entityEmbedding.artifactState, embeddingArtifactState.enum.selected),
    notDeleted(entityEmbedding),
    isNotNull(entityEmbedding.artifactHash),
    isNotNull(entityEmbedding.vectorHash),
    isNotNull(entityEmbedding.observedAt),
    isNotNull(entityEmbedding.indexedAt),
    // Older artifacts captured normalized text. The artifact hash identifies
    // the input that produced the payload, not a later publication's format.
    eq(
      normalizeSearchTextSql(sql`${entityEmbedding.embeddingText}`),
      normalizeSearchTextSql(sql`${searchDocument.semanticText}`),
    ),
  );
}

export async function loadVectorDocument(
  db: Database,
  cursor: { entityId: string; sourceHash: string },
  config: Config,
) {
  const [current] = await repositoryQueries(db)
    .select({
      doc: searchDocument,
      selected: {
        id: entityEmbedding.id,
        vectorHash: entityEmbedding.vectorHash,
      },
    })
    .from(entityIdentity)
    .innerJoin(
      searchDocument,
      vectorDocumentForIdentity(sql`${cursor.sourceHash}`),
    )
    .leftJoin(entityEmbedding, matchingSelectedVector(config))
    .where(eq(entityIdentity.id, cursor.entityId));
  return current;
}

const uuidPattern = z.regexes.uuid().source;

/** A selected vector or superseded revision owes no remote work. */
export async function settleCoveredVectorPasses(db: Database, config: Config) {
  const pass = sql`"Pass"`;
  await repositoryQueries(db).execute(sql`
    WITH picked AS MATERIALIZED (
      SELECT key, cursor FROM "Pass"
      WHERE name = ${"vectorize.sync"} AND "doneAt" IS NULL AND "cancelledAt" IS NULL
        AND "claimToken" IS NULL AND "claimDeadline" IS NULL AND "claimPartition" IS NULL
        AND "waitCause" IS NULL AND attempts < "maxAttempts" AND "availableAt" <= now()
        AND "runId" IS NULL AND ${passUnpromotedSql(pass)}
        ${workAdmissionQuietHoursEnd() ? sql`AND NOT ${passRoutineSql(pass)}` : sql``}
        AND jsonb_typeof(cursor) = 'object'
        AND NOT (cursor ?| ARRAY['verifySelected', 'visibilityChecks', 'restartCursor'])
        AND jsonb_typeof(cursor->'entityId') = 'string' AND cursor->>'entityId' ~ ${uuidPattern}
        AND jsonb_typeof(cursor->'sourceHash') = 'string'
        AND key = (cursor->>'entityId') || ':' || (cursor->>'sourceHash')
      ORDER BY "availableAt", "createdAt", key
      LIMIT 63
      FOR UPDATE SKIP LOCKED
    ), covered AS (
      SELECT picked.key FROM picked
      LEFT JOIN ${entityIdentity} ON ${entityIdentity.id} = (picked.cursor->>'entityId')::uuid
      LEFT JOIN ${searchDocument} ON ${vectorDocumentForIdentity(sql`picked.cursor->>'sourceHash'`)}
      LEFT JOIN ${entityEmbedding} ON ${matchingSelectedVector(config)}
      WHERE ${searchDocument.id} IS NULL OR ${entityEmbedding.id} IS NOT NULL
    )
    UPDATE "Pass" p SET
      "doneAt" = now(), "admittedAt" = NULL, "availableAt" = now(), "updatedAt" = now(),
      "claimToken" = NULL, "claimDeadline" = NULL, "claimPartition" = NULL,
      "waitCause" = NULL, "lastError" = NULL, attempts = 0, "transientFailures" = 0
    FROM covered WHERE p.name = ${"vectorize.sync"} AND p.key = covered.key
  `);
}
export async function retainedVectorArtifact(
  db: Database,
  doc: Pick<Document, "entityKind" | "entityId">,
  hash: string,
): Promise<Artifact | undefined> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(entityEmbedding)
    .where(
      and(
        eq(entityEmbedding.entityKind, doc.entityKind),
        eq(entityEmbedding.entityId, doc.entityId),
        eq(entityEmbedding.artifactHash, hash),
        notDeleted(entityEmbedding),
      ),
    );
  return row;
}
export async function lockVectorDocument(
  db: Database,
  doc: Document,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ id: string }>(
    sql`SELECT id FROM "SearchDocument" WHERE id=${doc.id}::uuid AND "sourceHash"=${doc.sourceHash} AND ${notDeleted("SearchDocument")} FOR UPDATE`,
  );
  return result.rows.length > 0;
}
export async function stageVectorArtifact(
  db: Database,
  doc: Document,
  hash: string,
  config: Config,
): Promise<Artifact | "prior_upload" | null> {
  if (!(await lockVectorDocument(db, doc))) return null;
  const existing = await retainedVectorArtifact(db, doc, hash);
  if (existing) return existing;
  const q = repositoryQueries(db);
  const pending = and(
    eq(entityEmbedding.entityId, doc.entityId),
    eq(entityEmbedding.entityKind, doc.entityKind),
    eq(entityEmbedding.provider, config.provider),
    eq(entityEmbedding.model, config.model),
    eq(entityEmbedding.dimensions, config.dimensions),
    sql`${entityEmbedding.artifactState} IN (${embeddingArtifactState.enum.prepared}, ${embeddingArtifactState.enum.submitting}, ${embeddingArtifactState.enum.submitted})`,
  );
  // A prior revision can still be uploading outside Postgres. Once its claim
  // ends, the document lock prevents it from staging another upload.
  // A remote upload that outlives its lease may leave an orphan after cleanup.
  // Its expired claim cannot publish it, and search only uses selected rows.
  const prefix = `${doc.entityId}:`;
  const {
    rows: [prior],
  } = await q.execute<{ uploading: boolean }>(sql`
    SELECT EXISTS (
      SELECT FROM "Pass" WHERE name = ${"vectorize.sync"}
        AND starts_with(key, ${prefix})
        AND key <> ${prefix + doc.sourceHash}
        AND "claimToken" IS NOT NULL AND "claimDeadline" > now()
    ) AS uploading
    FROM ${entityEmbedding} WHERE ${pending} LIMIT 1
  `);
  if (prior?.uploading) return "prior_upload";
  if (prior)
    await q
      .update(entityEmbedding)
      .set({
        artifactState: embeddingArtifactState.enum.retired,
        deletedAt: new Date(),
      })
      .where(pending);
  const [created] = await q
    .insert(entityEmbedding)
    .values({
      entityId: doc.entityId,
      entityKind: doc.entityKind,
      embeddingText: doc.semanticText,
      embeddingHash: hash,
      artifactHash: hash,
      ...config,
      artifactState: embeddingArtifactState.enum.prepared,
    })
    .returning();
  return created ?? null;
}
export async function recordVectorUpload(
  db: Database,
  id: string,
  receipt: string,
  vectorHash: string,
): Promise<void> {
  await repositoryQueries(db)
    .update(entityEmbedding)
    .set({
      submissionId: receipt,
      vectorHash,
      artifactState: embeddingArtifactState.enum.submitted,
    })
    .where(eq(entityEmbedding.id, id));
}
export async function selectVisibleVector(
  db: Database,
  doc: Document,
  id: string,
): Promise<void> {
  const q = repositoryQueries(db);
  const current = await lockVectorDocument(db, doc);
  if (current)
    await q.execute(
      sql`UPDATE "EntityEmbedding" SET "artifactState"=${embeddingArtifactState.enum.retired},"deletedAt"=now() WHERE "entityKind"=${doc.entityKind} AND "entityId"=${doc.entityId}::uuid AND id<>${id}::uuid AND ${notDeleted("EntityEmbedding")} AND "artifactState"=${embeddingArtifactState.enum.selected}`,
    );
  await q
    .update(entityEmbedding)
    .set(
      current
        ? {
            artifactState: embeddingArtifactState.enum.selected,
            observedAt: new Date(),
            indexedAt: new Date(),
          }
        : {
            artifactState: embeddingArtifactState.enum.retired,
            deletedAt: new Date(),
          },
    )
    .where(eq(entityEmbedding.id, id));
}
export async function retiredVectorIds(db: Database): Promise<string[]> {
  const rows = await repositoryQueries(db)
    .select({ id: entityEmbedding.id })
    .from(entityEmbedding)
    .where(vectorCleanupPendingSql(entityEmbedding))
    .limit(100);
  return rows.map((row) => row.id);
}

/** A result lookup can finish its original interrupted receipt without sending another call. */
export async function vectorLookupClaim(
  db: Database,
  id: string,
): Promise<
  { id: string; token: string | null; executor: string | null } | undefined
> {
  const { ask } = await import("~/server/db/kernel-schema");
  const [row] = await repositoryQueries(db)
    .select({ id: ask.id, token: ask.claimToken, executor: ask.executor })
    .from(ask)
    .where(
      and(
        eq(ask.id, id),
        eq(ask.executor, "vectorize.lookup"),
        sql`${ask.state} IN (${askState.enum.queued},${askState.enum.sent},${askState.enum.unknown})`,
        sql`${ask.cancelledAt} IS NULL`,
      ),
    );
  return row;
}
