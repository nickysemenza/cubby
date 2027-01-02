import type { R2Bucket } from "@cloudflare/workers-types";
import {
  auditEntitySchema,
  paidRetryAuditSubjects,
  type AuditEntityKind,
  type AuditJsonValue,
  type AuditLogListOut,
  type auditLogActionSchema,
} from "@cubby/schemas/audit";
import {
  auditChannelSchema,
  clientAppName,
  type AuditChannel,
  type WriteSource,
} from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  entityManifest,
  shortcodeEntities,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { auditEventSource } from "@cubby/schemas/event-source";
import {
  type DeviceId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type RunId,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { OrderScope } from "@cubby/schemas/values/filter";
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lte,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database } from "~/server/db";
import { EDGE_KEY_TARGET_ENTITY } from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { eqAny } from "~/server/db/helpers/query";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { auditLog } from "~/server/db/schema";
import { loadRecordPartyHooks } from "~/server/entity-kernel/plugins";
import {
  resolveDeletedRecordLogos,
  resolveEntityDisplayImages,
} from "~/server/entity-kernel/repo/entity-display-image";
import { identityShortcodes } from "~/server/entity-kernel/repo/entity-identity";
import {
  type EntityRef,
  lookupEntityLabels,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  auditActionSchema,
  AuditChanges,
  readStoredChanges,
  isNonEmptyString,
  AuditLogRow,
  encodeAuditCursor,
  encodeAuditPageCursor,
  decodeAuditCursor,
} from "./audit-log";
import { hydrateArchivedAuditChanges } from "./audit-log-blob-archive";

type AuditLogAction = z.infer<typeof auditLogActionSchema>;

async function orderMineCondition(member: LedgerPartyShortcode): Promise<SQL> {
  const { isMineSql, partyEntities } = await loadRecordPartyHooks();
  // Order-scoped subjects hidden under `orders: "mine"` when owned by another
  // member. Derived from `partyEntities` (excluding `task`, which always shows).
  const orderPartyEntities = partyEntities.filter(
    (entity) => entity !== "task",
  );
  return sql`(
    CASE ${auditLog.entityKind}
      ${sql.join(
        orderPartyEntities.map(
          (entity) =>
            sql`WHEN ${entity} THEN ${isMineSql(entity, sql`${auditLog.entityId}`, member)}`,
        ),
        sql` `,
      )}
      ELSE true
    END
  )`;
}

/**
 * Every FK-shaped ref (target entity + raw uuid value) named inside a single
 * entry's `changes` diff — both the `from` and `to` side of each field that
 * `EDGE_KEY_TARGET_ENTITY` recognizes as a foreign key. Feeds the same batched
 * `lookupShortcodes` round-trip as the entry's own `entityId`, so a raw uuid
 * inside `changes` (e.g. `vendorId`, `purchaseId`) never reaches an MCP
 * payload any more than the top-level `entityId` does.
 */
const changeTargetEntity = (
  entityKind: AuditEntityKind,
  field: string,
): ShortcodeEntity | undefined => {
  if (entityKind === "expense" && field === "supersedesExpense")
    return "expense";
  const declaration = entityManifest[entityKind];
  const physical = declaration.dbTable
    ? EDGE_KEY_TARGET_ENTITY.get(`${declaration.dbTable}.${field}`)
    : undefined;
  if (physical) return physical;
  const relationship = declaration.relationships.find(
    (relation) => relation.key === field,
  );
  // A link set (`blockedByIds`) is no column or relationship key, only a field.
  const target =
    relationship?.target ??
    entityFieldModels[entityKind].fields.find(({ key }) => key === field)
      ?.reference?.entity;
  return shortcodeEntities.find((entity) => entity === target);
};

function collectChangeRefs(
  entityKind: AuditEntityKind,
  changes: AuditChanges | null,
): EntityRef[] {
  if (!changes) return [];
  const dbTable = entityManifest[entityKind].dbTable;
  if (!dbTable) return [];

  const refs: EntityRef[] = [];
  const collectSide = (
    targetEntity: ShortcodeEntity,
    value: AuditJsonValue | undefined,
  ) => {
    if (Array.isArray(value)) {
      for (const item of value) collectSide(targetEntity, item);
      return;
    }
    if (isNonEmptyString(value) && z.uuid().safeParse(value).success)
      refs.push(parseEntityRef(targetEntity, value));
  };
  for (const [field, diff] of Object.entries(changes)) {
    const targetEntity = changeTargetEntity(entityKind, field);
    if (!targetEntity) continue;
    collectSide(targetEntity, diff.from);
    collectSide(targetEntity, diff.to);
  }
  return refs;
}

// The money writer serializes bigint cents as strings. Older public
// snapshots already stored numeric dollars. Keep explicit Minor fields raw.
function auditDollars(value: AuditJsonValue | undefined) {
  if (typeof value !== "string" || !/^-?\d+$/u.test(value)) return value;
  try {
    return minorToMoney(BigInt(value));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // An out-of-range historical value must not hide the entire feed.
    return value;
  }
}

/**
 * Project USD amounts as dollars and replace any FK-shaped `from`/`to`
 * value with its resolved shortcode. Non-FK fields, and values that didn't
 * resolve (deleted rows, malformed data, anything not in `shortcodeByRef`),
 * pass through unchanged — never coerced to null. `shortcodeByRef` must
 * already contain every ref `collectChangeRefs` found for this entry.
 */
function publicAuditChanges(
  entityKind: AuditEntityKind,
  changes: AuditChanges | null,
  shortcodeByRef: Map<string, string>,
): Record<string, { from?: AuditJsonValue; to?: AuditJsonValue }> | null {
  if (!changes) return null;
  const resolveValue = (
    targetEntity: ShortcodeEntity,
    value: AuditJsonValue | undefined,
  ): AuditJsonValue | undefined =>
    Array.isArray(value)
      ? value.map((item) => resolveValue(targetEntity, item) ?? null)
      : isNonEmptyString(value)
        ? (shortcodeByRef.get(entityRefKey(targetEntity, value)) ?? value)
        : value;

  const remapped: Record<
    string,
    { from?: AuditJsonValue; to?: AuditJsonValue }
  > = {};
  for (const [field, diff] of Object.entries(changes)) {
    // Recovery receipts are internal metadata, not edits to Task fields.
    if (
      entityKind === "task" &&
      (field === "maintenanceOccurrence" ||
        field === "maintenanceOccurrenceCorrection")
    )
      continue;
    if (
      (entityKind === "purchase" && field === "statedTotal") ||
      (entityKind === "expense" && field === "cost") ||
      (entityKind === "financialTransaction" && field === "amount") ||
      (entityKind === "ledgerTransfer" && field === "amount")
    ) {
      remapped[field] = {
        from: auditDollars(diff.from),
        to: auditDollars(diff.to),
      };
      continue;
    }
    const targetEntity = changeTargetEntity(entityKind, field);
    remapped[field] = targetEntity
      ? {
          from: resolveValue(targetEntity, diff.from),
          to: resolveValue(targetEntity, diff.to),
        }
      : { from: diff.from, to: diff.to };
  }
  return remapped;
}

type GetAuditLogParams = {
  entityKind?: AuditEntityKind;
  entityKinds?: readonly AuditEntityKind[];
  entityKindsExclude?: readonly AuditEntityKind[];
  entityId?: string;
  /**
   * Repo-only cohort narrowing (uuids, not shortcodes): the entity timeline
   * reads one audit window for every record in a list scope. Never exposed
   * on the browser/MCP audit input, whose subject is a single shortcode.
   */
  entityIds?: readonly string[];
  /** Mail and owned Run receipts follow the source record's member. */
  memberPartyId?: LedgerPartyId | null;
  /** Signed-in member's shortcode, used when `orders === "mine"`. */
  memberPartyShortcode?: LedgerPartyShortcode | null;
  /** `mine` hides other members' order subjects; omitted/`everyone` is unchanged. */
  orders?: OrderScope;
  channel?: AuditChannel | AuditChannel[];
  writeSource?: WriteSource | WriteSource[];
  action?: AuditLogAction | AuditLogAction[];
  oauthClientId?: string;
  /** Device and Run uuids; the workflow resolves the public shortcodes. */
  deviceId?: DeviceId;
  runId?: RunId;
  // Both ISO date strings — inclusive bounds on `createdAt`.
  createdAtFrom?: string;
  /** Exclusive member activity watermark. */
  createdAfter?: string;
  createdAtTo?: string;
  limit: number;
  cursor?: string; // Opaque composite cursor from `encodeAuditCursor`
};

/** Exposed for EXPLAIN ANALYZE verification against the exact read statement. */
export async function buildAuditLogQuery(
  db: Database,
  params: GetAuditLogParams,
) {
  // Retry receipts are the only visible audit rows on these work subjects.
  const conditions: SQL[] = [
    inArray(auditLog.entityKind, auditEntitySchema.options),
    sql`(${auditLog.entityKind} <> ALL(${textArrayParam(paidRetryAuditSubjects)})
      OR (${auditLog.provenance}->>'rule' = 'paid-retry-under-one-dollar' AND (
        ${auditLog.entityKind} = ${"imageJob"}
        OR (${auditLog.entityKind} = ${"email"} AND EXISTS (
          SELECT FROM "Email" mail WHERE mail.id = ${auditLog.entityId}
            AND mail."ledgerPartyId" = ${params.memberPartyId ?? null}::uuid
            AND ${notDeleted("mail")}
        ))
        OR (${auditLog.entityKind} = ${"run"} AND EXISTS (
          SELECT FROM "Run" owner WHERE owner.id = ${auditLog.entityId}
            AND (owner."ledgerPartyId" IS NULL OR owner."ledgerPartyId" = ${params.memberPartyId ?? null}::uuid)
            AND ${notDeleted("owner")}
        ))
      )))`,
  ];

  if (params.entityKinds?.length)
    conditions.push(inArray(auditLog.entityKind, [...params.entityKinds]));
  if (params.entityKindsExclude?.length)
    conditions.push(
      notInArray(auditLog.entityKind, [...params.entityKindsExclude]),
    );
  if (params.entityKind) {
    conditions.push(eq(auditLog.entityKind, params.entityKind));
  }

  if (params.entityId) {
    conditions.push(eq(auditLog.entityId, params.entityId));
  }

  if (params.entityIds?.length) {
    conditions.push(inArray(auditLog.entityId, [...params.entityIds]));
  }

  const channelCondition = eqAny(auditLog.channel, params.channel);
  if (channelCondition) conditions.push(channelCondition);
  const sourceCondition = eqAny(auditLog.writeSource, params.writeSource);
  if (sourceCondition) conditions.push(sourceCondition);
  const actionCondition = eqAny(auditLog.action, params.action);
  if (actionCondition) conditions.push(actionCondition);
  if (params.oauthClientId)
    conditions.push(eq(auditLog.oauthClientId, params.oauthClientId));
  if (params.deviceId) conditions.push(eq(auditLog.deviceId, params.deviceId));
  if (params.runId) conditions.push(eq(auditLog.runId, params.runId));

  if (params.createdAfter)
    conditions.push(gt(auditLog.createdAt, new Date(params.createdAfter)));
  if (params.createdAtFrom) {
    conditions.push(gte(auditLog.createdAt, new Date(params.createdAtFrom)));
  }

  if (params.createdAtTo) {
    conditions.push(lte(auditLog.createdAt, new Date(params.createdAtTo)));
  }

  if (params.orders === "mine" && params.memberPartyShortcode != null) {
    conditions.push(await orderMineCondition(params.memberPartyShortcode));
  }

  // Cursor-based pagination: get entries older than cursor. ANDs with
  // `createdAtTo` above rather than reconciling the two — both are upper
  // bounds on the same indexed column, so the extra predicate is index-served
  // and simply narrows the window further.
  if (params.cursor) {
    const cursor = decodeAuditCursor(params.cursor);
    conditions.push(
      sql`(${auditLog.createdAt}, ${auditLog.id}) < (${cursor.createdAtIso}::timestamp, ${cursor.id}::uuid)`,
    );
  }

  return {
    query: getRelationalDb(db).query.auditLog.findMany({
      where: {
        RAW: (table: PgTable) => relationalSql(table, and(...conditions)),
      },
      extras: {
        createdAtIso: (table: PgTable) =>
          relationalSql(
            table,
            sql<string>`to_char(${auditLog.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
              "createdAtIso",
            ),
          ),
      },
      orderBy: (table: PgTable) =>
        [desc(auditLog.createdAt), desc(auditLog.id)].map((value) =>
          relationalSql(table, value),
        ),
      limit: params.limit + 1, // Fetch one extra to determine if there's more
      with: {
        identity: {
          columns: { shortcode: true },
          with: { canonical: { columns: { shortcode: true } } },
        },
        user: {
          columns: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        device: { columns: { shortcode: true, name: true } },
        run: { columns: { shortcode: true } },
        client: { columns: { name: true } },
      },
    }),
  };
}

export async function getAuditLog(
  db: Database,
  params: GetAuditLogParams,
  options?: { archiveBucket?: R2Bucket | null },
): Promise<AuditLogListOut> {
  if (params.entityIds && params.entityIds.length === 0) return { entries: [] };
  const { query } = await buildAuditLogQuery(db, params);
  const entries = await query;

  const hasMore = entries.length > params.limit;
  const pageEntries = hasMore ? entries.slice(0, params.limit) : entries;
  const hydratedChanges = await hydrateArchivedAuditChanges(
    pageEntries.map((entry) => entry.changes),
    { bucket: options?.archiveBucket },
  );
  const returnEntries: AuditLogRow[] = pageEntries.map(
    ({ createdAtIso: _createdAtIso, ...entry }, index) => ({
      ...entry,
      action: auditActionSchema.parse(entry.action),
      channel: auditChannelSchema.parse(entry.channel),
      changes:
        hydratedChanges[index] == null
          ? null
          : readStoredChanges(hydratedChanges[index]),
    }),
  );
  const lastEntry = pageEntries.at(-1);
  const nextCursor =
    hasMore && lastEntry
      ? encodeAuditPageCursor({
          createdAt: lastEntry.createdAtIso,
          id: lastEntry.id,
        })
      : undefined;

  const entryRefs: EntityRef[] = returnEntries.map((entry) =>
    parseEntityRef(entry.entityKind, entry.entityId),
  );
  const entryChangeRefs = returnEntries.map((entry) =>
    collectChangeRefs(entry.entityKind, entry.changes),
  );
  const changeRefs = entryChangeRefs.flat();

  // AuditLog's identity FK guarantees every subject has an Entity row. Read
  // those codes once, including codes inside changes, instead of querying each
  // payload table again for the same shortcodes.
  // Change refs share the subject's label and image batches so a
  // relationship diff renders as the record it points at.
  const labelRefs = [...entryRefs, ...changeRefs];
  const [nameByRef, displayImageByRef, identities, deletedLogoByRef] =
    await Promise.all([
      lookupEntityLabels(db, labelRefs),
      resolveEntityDisplayImages(
        db,
        labelRefs.map(({ entity, id }) => ({
          entityKind: entity,
          entityId: id,
        })),
      ),
      identityShortcodes(
        db,
        changeRefs.map((ref) => ref.id),
      ),
      // A deleted record resolves no image; its history still names the business.
      resolveDeletedRecordLogos(
        db,
        entryRefs.map(({ entity, id }) => ({
          entityKind: entity,
          entityId: id,
        })),
      ),
    ]);
  const shortcodeByRef = new Map(
    changeRefs.flatMap((ref) => {
      const identity = identities.get(ref.id);
      const shortcode =
        identity?.kind === ref.entity ? identity.shortcode : null;
      return shortcode
        ? [
            [
              entityRefKey(ref.entity, ref.id),
              parseShortcodeFor(ref.entity, shortcode),
            ] as const,
          ]
        : [];
    }),
  );
  return {
    entries: returnEntries.map(
      (
        {
          id,
          entityId,
          identity,
          changes,
          oauthClientId,
          client,
          deviceId: _deviceId,
          runId: _runId,
          device,
          run,
          ...entry
        },
        index,
      ) => {
        const writer = {
          oauthClient: oauthClientId
            ? { id: oauthClientId, name: client?.name ?? null }
            : null,
          device: device
            ? {
                id: parseShortcodeFor("device", device.shortcode),
                name: device.name,
              }
            : null,
          clientName: entry.clientName ? clientAppName(entry.clientName) : null,
        };
        return {
          ...entry,
          ...writer,
          source: auditEventSource({ ...entry, ...writer }),
          runId: run ? parseShortcodeFor("run", run.shortcode) : null,
          entryKey: encodeAuditCursor({ id, createdAt: entry.createdAt }),
          // `Entity` still knows a hard-deleted payload's code.
          entityId: identity?.shortcode ?? null,
          canonicalEntityId: identity?.canonical?.shortcode ?? null,
          entityName:
            nameByRef.get(entityRefKey(entry.entityKind, entityId)) ?? null,
          displayImage:
            displayImageByRef.get(entityRefKey(entry.entityKind, entityId)) ??
            deletedLogoByRef.get(entityRefKey(entry.entityKind, entityId)) ??
            null,
          changes: publicAuditChanges(
            entry.entityKind,
            changes,
            shortcodeByRef,
          ),
          references: Object.fromEntries(
            entryChangeRefs[index]!.flatMap((ref) => {
              const key = entityRefKey(ref.entity, ref.id);
              const shortcode = shortcodeByRef.get(key);
              return shortcode
                ? [
                    [
                      shortcode,
                      {
                        name: nameByRef.get(key) ?? null,
                        displayImage: displayImageByRef.get(key) ?? null,
                      },
                    ],
                  ]
                : [];
            }),
          ),
        };
      },
    ),
    nextCursor,
  };
}
