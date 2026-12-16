import { entitySchema } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { fieldSuggestionContextKeys } from "@cubby/schemas/field-suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { repositoryReadBinding } from "~/server/entity-kernel/read.boundary";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { fieldWriteRevision } from "~/server/generic/audit-log/repo/field-write";
import { canonicalJson } from "~/server/lib/canonical-json";

const sourceTable = (entity: string) => {
  const table = Object.entries(SHORTCODE_TABLE).find(
    ([key]) => key === entity,
  )?.[1];
  if (!table) throw new Error(`No authoritative table: ${entity}`);
  return table;
};

function fieldInputPolicy(entity: string, field: string) {
  const kind = entitySchema.parse(entity);
  const model = entityFieldModels[kind].fields.find(
    (candidate) => candidate.key === field,
  );
  if (!model) throw new Error(`Unknown suggestion field: ${entity}.${field}`);
  const policy = model.control?.suggest;
  const backings =
    policy && "backedBy" in policy ? (policy.backedBy ?? []) : [];
  const keys = [
    ...new Set(
      fieldSuggestionContextKeys(kind, [
        field,
        ...(policy?.basis ?? []),
        ...backings.map((backing) =>
          "via" in backing ? backing.via : backing.column,
        ),
      ]),
    ),
  ].sort();
  return {
    kind,
    table: sourceTable(entity),
    backings,
    keys,
  };
}

/** Exact authoritative target/basis snapshot also catches SQL-only writers. */
export async function fieldInputFingerprint(
  db: RepositoryQueryInput,
  entity: string,
  recordId: string,
  field: string,
  options: { lock?: boolean } = {},
) {
  const fingerprint = await fieldInputFingerprintIfLive(
    db,
    entity,
    recordId,
    field,
    options,
  );
  if (fingerprint === null)
    throw new Error(
      `Suggestion subject is no longer live: ${entity}:${recordId}`,
    );
  return fingerprint;
}

/** Discovery skips deleted subjects; write fences still require a live subject. */
async function fieldInputFingerprintIfLive(
  db: RepositoryQueryInput,
  entity: string,
  recordId: string,
  field: string,
  options: { lock?: boolean } = {},
) {
  const { kind, table, backings, keys } = fieldInputPolicy(entity, field);
  const [source] = (
    await getDb(db).execute<{ value: unknown }>(sql`
      SELECT to_jsonb(r) AS value FROM ${table} r
      WHERE r.id=${recordId}::uuid AND ${notDeleted("r")}
      LIMIT 1 ${options.lock ? sql`FOR UPDATE` : sql``}
    `)
  ).rows;
  if (!source) return null;
  const row = z.record(z.string(), z.json()).parse(source.value);
  const basis = Object.fromEntries(keys.map((key) => [key, row[key] ?? null]));
  for (const backing of backings) {
    if (!("entity" in backing)) continue;
    const target = Object.entries(SHORTCODE_TABLE).find(
      ([key]) => key === backing.entity,
    )?.[1];
    if (!target) throw new Error(`Unknown backing table: ${backing.entity}`);
    const id = row[backing.via];
    const [related] =
      typeof id === "string"
        ? (
            await getDb(db).execute<{ value: unknown }>(sql`
      SELECT to_jsonb(r)-ARRAY['createdAt','updatedAt','verifiedAt','lastVerifiedAt','lastSeenAt']::text[] AS value
      FROM ${target} r WHERE r.id=${id}::uuid AND ${notDeleted("r")} LIMIT 1 ${options.lock ? sql`FOR SHARE` : sql``}
    `)
          ).rows
        : [];
    basis[`${backing.entity}.${backing.column}`] = z
      .json()
      .parse(related?.value ?? null);
  }
  const missingKeys = keys.filter((key) => !Object.hasOwn(row, key));
  if (missingKeys.length) {
    const binding = await repositoryReadBinding(kind);
    const inputs = await binding.suggestionInputSql(missingKeys);
    if (inputs.length) {
      const entries = inputs.flatMap(([key, value]) => [
        sql`${key}::text`,
        value,
      ]);
      const [computed] = (
        await getDb(db).execute<{ value: unknown }>(sql`
        SELECT jsonb_build_object(${sql.join(entries, sql`, `)}) AS value
        FROM ${table} WHERE ${table.id} = ${recordId}::uuid
      `)
      ).rows;
      Object.assign(
        basis,
        z.record(z.string(), z.json()).parse(computed?.value ?? {}),
      );
    }
  }
  // Direct reference rows are input; the model sees no ancestor beyond them.
  // Inherited classification resolves through `classificationEvidence`, and
  // finance fields check their own review fingerprint.
  for (const key of keys) {
    const reference = entityFieldModels[kind].fields.find(
      (candidate) => candidate.key === key,
    )?.reference;
    if (!reference) continue;
    const target = Object.entries(SHORTCODE_TABLE).find(
      ([entity]) => entity === reference.entity,
    )?.[1];
    if (!target) continue;
    const raw = row[key];
    const ids = z
      .array(z.uuid())
      .parse(raw == null ? [] : Array.isArray(raw) ? raw : [raw]);
    const related = ids.length
      ? (
          await getDb(db).execute<{ value: unknown }>(sql`
        SELECT to_jsonb(r)-ARRAY['createdAt','updatedAt','verifiedAt','lastVerifiedAt','lastSeenAt']::text[] AS value
        FROM ${target} r WHERE r.id=ANY(${uuidArrayParam(ids)}) AND ${notDeleted("r")} ORDER BY r.id ${options.lock ? sql`FOR SHARE` : sql``}
      `)
        ).rows
      : [];
    basis[`reference:${key}`] = related.map((item) =>
      z.json().parse(item.value),
    );
  }
  basis.fieldWriteIntent = await fieldWriteRevision(db, kind, recordId, field);
  return sha256Hex(canonicalJson(basis));
}
