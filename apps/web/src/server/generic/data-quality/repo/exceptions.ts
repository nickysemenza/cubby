import type { ActorContext } from "@cubby/schemas/context";
import {
  type ClearDataExceptionInput,
  type DataExceptionEntity,
  type DataQuality,
  dataCheckExemptible,
  dataCheckEntity,
  dataException,
  dataExceptionEntity,
  type SetDataExceptionInput,
} from "@cubby/schemas/data-quality";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_NOT_FOUND_REASON,
  parseEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import type { dataQualityContract } from "~/contracts/data-quality.contract";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { dataExceptionRecord, email, entityIdentity } from "~/server/db/schema";
import {
  loadDataQualityExceptionHooks,
  resolveCurrentMemberLedgerParty,
} from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  assertRecordWorkUnchanged,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  exceptionReasonsFor,
  isResearchWaitReason,
  researchDuplicateReason,
  researchDistinctReason,
} from "~/server/generic/data-quality/repo/exception-reasons";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { storedEntryFor } from "./entry";
import { loadDataQualities } from "./hydrate";
import {
  checksOf,
  currentPairDecisionSql,
  currentQualityException,
  openResearchDuplicateSql,
  PHOTO_PURCHASE_DUPLICATE_CLUSTER,
  RESEARCH_DUPLICATE_CLUSTER,
} from "./sql";
import {
  evaluateLiveQuality,
  prepareQualityPublications,
  publishQualitySnapshots,
} from "./stored";

const recordSubject = (entity: string, id: string) => `${entity}:${id}`;

/** One open question per unordered Product or Vendor pair. */
export const researchDuplicateKey = (subject: string, other: string) =>
  `${RESEARCH_DUPLICATE_CLUSTER}:${[subject, other].sort().join("|")}`;

const researchRunId = async (db: Database, actor: ActorContext, run?: string) =>
  run
    ? resolveOrThrow(db, "run", run)
    : actor.agentId?.startsWith("pi:")
      ? (actor.runId ?? null)
      : null;

const storedException = (row: {
  check: string;
  reason: string;
  note: string;
}) =>
  dataException.parse({ check: row.check, reason: row.reason, note: row.note });

const compareExceptions = (left: { check: string }, right: { check: string }) =>
  left.check.localeCompare(right.check);

async function verifyResearchBasis(
  db: Database,
  records: readonly { entity: string; id: string }[],
  readAt: string | undefined,
  assignedAt: Date | null,
) {
  const checkedAt = readAt ? new Date(readAt) : assignedAt;
  const [clock] = await getDb(db).execute<{ at: string }>(
    sql`SELECT clock_timestamp()::text AS at`,
    "objects",
  );
  if (!checkedAt || !clock || checkedAt.getTime() > Date.parse(clock.at))
    throw createAppError(
      "RECORD_WORK_STALE",
      "Read the current evidence before recording your research outcome.",
    );
  await assertRecordWorkUnchanged(db, records, checkedAt);
}

async function verifyOptionalResearchRun(
  source: Database,
  actor: ActorContext,
  runId: RunId | null,
): Promise<Date | null> {
  if (!runId || (actor.agentId?.startsWith("pi:") && actor.runId === runId))
    return null;
  const { verifyMemberSessionRun } = await loadDataQualityExceptionHooks();
  return verifyMemberSessionRun(source, actor, runId);
}

const mutateException = async (
  db: Database,
  input: SetDataExceptionInput | ClearDataExceptionInput,
  actor: ActorContext,
): Promise<DataQuality> => {
  const parsed = dataExceptionEntity.safeParse(
    parseShortcode(input.entityId)?.type,
  );
  if (!parsed.success) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${input.entityId} cannot record data exceptions.`,
    );
  }
  const entityKind: DataExceptionEntity = parsed.data;
  if (dataCheckEntity[input.check] !== entityKind) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${input.check} does not apply to ${entityKind} data quality.`,
    );
  }
  if (
    "reason" in input &&
    !exceptionReasonsFor(input.check).includes(input.reason)
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${input.reason} is not allowed for ${input.check}.`,
    );
  }
  const id = await resolveOrThrow(db, entityKind, input.entityId);
  const table = storedEntryFor(entityKind).table;
  const researchWait = "reason" in input && isResearchWaitReason(input.reason);
  const researchCheck =
    researchChecks.has(input.check) &&
    (entityKind === "product" || entityKind === "vendor");
  const runId =
    "reason" in input && (input.run || researchWait || researchCheck)
      ? await researchRunId(db, actor, input.run)
      : null;
  if (
    researchWait &&
    ((actor.agentId?.startsWith("pi:") && !runId) ||
      (!runId && !input.checkedAt))
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "Research outcomes require the evidence read time (checkedAt) or a Run.",
    );
  const absence =
    "reason" in input && input.reason === "not_issued"
      ? {
          check: input.check,
          reason: input.reason,
          citation: input.note.trim(),
          rulesVersion: storedEntryFor(entityKind).rulesVersion,
          reviewOn: "identity_or_fact_change",
        }
      : null;
  const researchAssignment = researchWait ? runId : null;
  const moneyCheck =
    entityKind === "purchase" &&
    (input.check === "paperwork_mismatch" ||
      input.check === "settlement_mismatch");

  await withTransaction(db, async (tx) => {
    if (moneyCheck || researchWait || researchCheck || runId)
      await acquireMoneyLock(tx);
    const source = databaseForTransaction(tx);
    const assignedAt = await verifyOptionalResearchRun(source, actor, runId);
    // Lock the record so concurrent waiver edits serialize on it.
    const locked = await tx.execute(
      sql`SELECT 1 FROM ${table} WHERE ${table.id} = ${id} AND ${liveQualityRow(table)} FOR UPDATE`,
      "objects",
    );
    const [live] = locked.length
      ? await evaluateLiveQuality(tx, storedEntryFor(entityKind), [id])
      : [];
    if (!live) {
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[entityKind],
        `${entityKind} not found: ${input.entityId}`,
      );
    }
    if ("reason" in input && input.check === "email_original_missing") {
      const [source] = await tx
        .select({ status: email.status })
        .from(email)
        .where(eq(email.id, parseEntityId("email", id)))
        .limit(1);
      if (input.reason !== "unavailable" || source?.status !== "deleted")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Only a confirmed deleted Email can close this research gap with an unavailable finding.",
        );
    }
    const current = (
      await tx
        .select()
        .from(dataExceptionRecord)
        .where(
          and(
            eq(dataExceptionRecord.entityId, id),
            inArray(dataExceptionRecord.check, [...checksOf(entityKind)]),
          ),
        )
        .orderBy(dataExceptionRecord.check)
    )
      .map(storedException)
      .sort(compareExceptions);
    const delegated = piPublicationCheck();
    if (actor.agentId?.startsWith("pi:") && !delegated)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The Run has no approved record assignment.",
      );
    if (delegated && researchWait) {
      await delegated([id]);
    } else if (delegated) {
      if (
        !("reason" in input) ||
        input.check !== "email_original_missing" ||
        input.reason !== "unavailable" ||
        current.some((item) => item.check === input.check)
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The Pi can record only the verified loss of an original without an existing waiver.",
        );
      const sibling = await tx.execute(
        sql`
        SELECT 1 FROM "Email" original
        JOIN "OrderMail" source ON source.id = original."orderMailId"
        JOIN "OrderMailEvent" event ON event."orderMailId" = source.id AND event."supersededAt" IS NULL
        JOIN "OrderMailEvent" other ON other."orderId" = event."orderId"
          AND other."orderMailId" <> source.id AND other."supersededAt" IS NULL
        JOIN "OrderMail" retained ON retained.id = other."orderMailId"
          AND retained."ledgerPartyId" = original."ledgerPartyId"
          AND retained."vendorId" IS NOT DISTINCT FROM source."vendorId"
        WHERE original.id = ${id}
          AND ${unwithdrawnMailEventSql(sql`event.id`)}
          AND ${unwithdrawnMailEventSql(sql`other.id`)}
        LIMIT 1`,
        "objects",
      );
      if (sibling.length)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "A retained sibling order can reopen research for this Email.",
        );
      await delegated([id]);
    }
    if (researchWait) {
      if (
        live.checks[input.check] !== "gap" &&
        !current.some(
          (item) =>
            item.check === input.check && isResearchWaitReason(item.reason),
        )
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This record has no missing fact to research.",
        );
      await verifyResearchBasis(
        source,
        [{ entity: entityKind, id }],
        input.checkedAt,
        assignedAt,
      );
    }
    if ("reason" in input) {
      // An existing waiver may be edited; a new one needs a current gap.
      const state = live.checks[input.check];
      const waivable =
        current.some((item) => item.check === input.check) || state === "gap";
      if (!waivable) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${input.check} is not an active ${entityKind} data gap.`,
        );
      }
    }
    const now = new Date();
    const retained = current.filter((item) => item.check !== input.check);
    const note =
      delegated && !researchWait
        ? "The Email provider confirmed that the original was deleted."
        : "reason" in input
          ? input.note.trim()
          : "";
    if ("reason" in input) {
      await tx
        .insert(dataExceptionRecord)
        .values({
          entityId: id,
          entityKind: entityKind,
          check: input.check,
          reason: input.reason,
          note,
          ...(researchWait && { updatedAt: sql`now() AT TIME ZONE 'UTC'` }),
        })
        .onConflictDoUpdate({
          target: [dataExceptionRecord.entityId, dataExceptionRecord.check],
          set: {
            reason: input.reason,
            note,
            updatedAt: researchWait ? sql`now() AT TIME ZONE 'UTC'` : now,
          },
        });
    } else {
      await tx
        .delete(dataExceptionRecord)
        .where(
          and(
            eq(dataExceptionRecord.entityId, id),
            eq(dataExceptionRecord.check, input.check),
          ),
        );
    }
    const next = (
      "reason" in input
        ? [
            ...retained,
            {
              check: input.check,
              reason: input.reason,
              note,
            },
          ]
        : retained
    ).sort(compareExceptions);
    await tx.execute(
      sql`UPDATE ${table} SET "updatedAt" = ${now} WHERE ${table.id} = ${id}`,
    );
    await recordChange(tx, { kind: "source", categories: [entityKind] });
    const changes = computeChanges(
      { dataExceptions: current },
      { dataExceptions: next },
      ["dataExceptions"],
    );
    if (
      (changes || researchAssignment || absence) &&
      isAuditableEntity(entityKind)
    ) {
      await logAuditEntry(tx, actor, {
        entityKind,
        entityId: id,
        action: "update",
        changes: {
          ...(changes ?? { dataExceptions: { from: current, to: next } }),
          ...(absence && { absence: { from: null, to: absence } }),
          ...(researchAssignment && {
            researchAssignment: { from: null, to: researchAssignment },
          }),
        },
      });
    }
    if (
      researchWait ||
      researchCheck ||
      current.some(
        (item) =>
          item.check === input.check && isResearchWaitReason(item.reason),
      )
    ) {
      await publishQualitySnapshots(tx, {
        kind: entityKind,
        ids: [id],
        rows: await prepareQualityPublications(tx, entityKind, [id]),
      });
    }
    if (runId && "reason" in input) {
      const fingerprint = await sha256Hex(
        JSON.stringify([id, input.check, input.reason, note]),
      );
      const { insertOperation } = await loadDataQualityExceptionHooks();
      await insertOperation(
        tx,
        {
          runId,
          operationId: `${researchWait ? "research-wait" : "research-exception"}:${fingerprint}`,
          kind: "member_session_evidence",
          inputFingerprint: fingerprint,
          state: "completed",
          result: { target: { entityKind, entityId: id, state: "completed" } },
        },
        { ifAbsent: true },
      );
    }
  });

  // The mutation response reflects the saved decision without repairing publication.
  const quality = (await loadDataQualities(db, entityKind, [id], "live")).get(
    id,
  );
  if (!quality) {
    throw new Error(`Data quality was not loaded for ${input.entityId}`);
  }
  return quality;
};

export const setDataException = (
  db: Database,
  input: SetDataExceptionInput,
  actor: ActorContext,
) => mutateException(db, input, actor);

export const clearDataException = (
  db: Database,
  input: ClearDataExceptionInput,
  actor: ActorContext,
) => mutateException(db, input, actor);

type ReportInput = z.output<
  typeof dataQualityContract.ops.reportResearchDuplicate.input
>;

export async function reportResearchDuplicate(
  db: Database,
  actor: ActorContext,
  input: ReportInput,
) {
  const kind = parseShortcode(input.record)?.type;
  const refuse = () =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Compare two distinct, live Products or two distinct, live Vendors.",
    );
  if (
    (kind !== "product" && kind !== "vendor") ||
    kind !== parseShortcode(input.candidate)?.type ||
    !(await resolveCurrentMemberLedgerParty(db, actor))
  )
    throw refuse();
  const runId = await researchRunId(db, actor, input.run);
  if (
    (actor.agentId?.startsWith("pi:") && !runId) ||
    (!runId && !input.checkedAt)
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "A duplicate report needs the evidence read time (checkedAt) or a Run.",
    );
  return withMoneyLock(db, async (tx) => {
    const id = await resolveLiveShortcode(tx, input.record, kind);
    const candidate = await resolveLiveShortcode(tx, input.candidate, kind);
    if (!id || !candidate || id === candidate) throw refuse();
    const pairKey = researchDuplicateKey(
      recordSubject(kind, id),
      recordSubject(kind, candidate),
    );
    const operationId = `research-duplicate:${id}:${pairKey}`;
    const assignedAt = await verifyOptionalResearchRun(tx, actor, runId);
    const delegated = piPublicationCheck();
    if (actor.agentId?.startsWith("pi:") && !delegated) throw refuse();
    await delegated?.([id]);
    const { insertOperation, readOperation } =
      await loadDataQualityExceptionHooks();
    if (runId && (await readOperation(getDb(tx), { runId, operationId })))
      return { offered: false };
    await verifyResearchBasis(
      tx,
      [
        { entity: kind, id },
        { entity: kind, id: candidate },
      ],
      input.checkedAt,
      assignedAt,
    );
    const publishedPairKey = await publishResearchPair(
      tx,
      kind,
      id,
      candidate,
      input.note,
      actor,
    );
    if (!publishedPairKey) return { offered: false };
    if (runId)
      await insertOperation(
        getDb(tx),
        {
          runId,
          operationId,
          kind: "member_session_evidence",
          inputFingerprint: publishedPairKey,
          state: "completed",
          result: {
            target: { entityKind: kind, entityId: id, state: "completed" },
          },
        },
        { ifAbsent: true },
      );
    return { offered: true };
  });
}

/**
 * The newest identity Decision between two Products or two Vendors, following
 * merged aliases on both sides (`same`, `distinct` or `release`), or undefined.
 */
export async function currentPairDecision(
  tx: Database,
  kind: "product" | "vendor",
  id: string,
  candidate: string,
) {
  const result = await repositoryQueries(tx).execute<{
    kind: string;
    id: string;
  }>(currentPairDecisionSql(kind, sql`${id}`, sql`${candidate}`));
  return result.rows[0];
}

export async function publishBrandResearchCollision(
  tx: Database,
  subject: string,
  other: string,
) {
  const id = subject.slice("product:".length);
  const candidate = other.slice("product:".length);
  const decision = await currentPairDecision(tx, "product", id, candidate);
  if (decision?.kind === "distinct") {
    await storeDistinctBrand(tx, id, decision.id);
    return;
  }
  if (!decision || decision.kind === "release")
    await publishResearchPair(
      tx,
      "product",
      id,
      candidate,
      "The proposed brand would give these Products the same name and brand.",
      undefined,
      true,
    );
}

async function storeDistinctBrand(tx: Database, id: string, decision: string) {
  await repositoryQueries(tx).execute(sql`
    INSERT INTO "DataException" ("entityId", "entityKind", "check", reason, note, "updatedAt")
    VALUES (${id}::uuid, ${"product"}, ${"product_brand"}, ${researchDistinctReason},
      ${"Keeping these Products separate leaves the brand empty. Decision "} || ${decision},
      statement_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("entityId", "check") DO UPDATE SET reason = excluded.reason, note = excluded.note,
      "updatedAt" = excluded."updatedAt"
    WHERE "DataException".reason = ${researchDuplicateReason}
       OR ("DataException".reason = ${researchDistinctReason}
         AND ("DataException".note <> excluded.note OR NOT (${currentQualityException()})))`);
}

async function publishResearchPair(
  tx: Database,
  kind: "product" | "vendor",
  id: string,
  candidate: string,
  note: string,
  actor?: ActorContext,
  brandOnly = false,
) {
  if (!brandOnly) {
    const answer = await currentPairDecision(tx, kind, id, candidate);
    if (answer && answer.kind !== "release") return false;
  }
  const subject = recordSubject(kind, id);
  const other = recordSubject(kind, candidate);
  const pairQuality = await prepareQualityPublications(tx, kind, [
    id,
    candidate,
  ]);
  const quality = pairQuality.find((row) => row.entityId === id);
  const queries = repositoryQueries(tx);
  const pair = await queries
    .select({ id: entityIdentity.id, shortcode: entityIdentity.shortcode })
    .from(entityIdentity)
    .where(inArray(entityIdentity.id, [id, candidate]))
    .orderBy(asc(entityIdentity.createdAt), asc(entityIdentity.id));
  const openGaps = new Map(
    pairQuality.map((row) => [
      row.entityId,
      Object.values(row.checks).filter((state) => state === "gap").length,
    ]),
  );
  pair.sort(
    (a, b) =>
      (openGaps.get(a.id) ?? Infinity) - (openGaps.get(b.id) ?? Infinity),
  );
  const [first, second] = pair;
  if (!first?.shortcode || !second?.shortcode) return false;
  const records = [first.shortcode, second.shortcode];
  const pairKey = researchDuplicateKey(subject, other);
  const { upsertNeedsYouQuestion } = await loadDataQualityExceptionHooks();
  await upsertNeedsYouQuestion(tx, {
    dedupeKey: pairKey,
    kind: "duplicate_or_conflict",
    clusterKey: RESEARCH_DUPLICATE_CLUSTER,
    prompt: `Review a possible duplicate. ${note}`,
    primaryEntity: kind,
    primaryEntityId: first.id,
    primaryShortcode: first.shortcode,
    secondaryEntity: kind,
    secondaryEntityId: second.id,
    secondaryShortcode: second.shortcode,
    actions: [
      {
        id: "merge",
        label: "Review merge",
        kind: "merge_same",
        payload: { researchMerge: { entity: kind, records } },
      },
      {
        id: "distinct",
        label: "Keep the records separate",
        kind: "keep_distinct",
        payload: {},
      },
    ],
    metadata: {
      subject,
      other,
      ...(brandOnly && { cohort: "brand_collision" }),
    },
  });
  const pending = [...researchChecks].filter(
    (check) =>
      quality?.checks[check] === "gap" &&
      dataCheckExemptible[check] &&
      (!brandOnly || check === "product_brand"),
  );
  if (quality && pending.length) {
    const storedBefore = await queries
      .select()
      .from(dataExceptionRecord)
      .where(eq(dataExceptionRecord.entityId, id));
    const currentExceptions = storedBefore
      .map(storedException)
      .sort(compareExceptions);
    const pendingSet = new Set<string>(pending);
    await queries
      .insert(dataExceptionRecord)
      .values(
        pending.map((check) => ({
          entityId: id,
          entityKind: kind,
          check,
          reason: researchDuplicateReason,
          note,
          updatedAt: sql`now() AT TIME ZONE 'UTC'`,
        })),
      )
      .onConflictDoUpdate({
        target: [dataExceptionRecord.entityId, dataExceptionRecord.check],
        set: {
          reason: researchDuplicateReason,
          note,
          updatedAt: sql`now() AT TIME ZONE 'UTC'`,
        },
      });
    const nextExceptions = [
      ...currentExceptions.filter((item) => !pendingSet.has(item.check)),
      ...pending.map((check) => ({
        check,
        reason: researchDuplicateReason,
        note,
      })),
    ].sort(compareExceptions);
    const changes = computeChanges(
      { dataExceptions: currentExceptions },
      { dataExceptions: nextExceptions },
      ["dataExceptions"],
    );
    if (changes && actor)
      await logAuditEntry(tx, actor, {
        entityKind: kind,
        entityId: id,
        action: "update",
        changes,
      });
    await publishQualitySnapshots(tx, { kind, ids: [id], rows: [quality] });
  }
  return pairKey;
}

export async function retireResearchDuplicates(
  tx: Database,
  kind: "product" | "vendor",
  ids: readonly string[],
) {
  const records = canonicalUuids(ids);
  await removeResearchDuplicates(
    tx,
    kind,
    sql`("primaryEntityId" = ANY(${uuidArrayParam(records)}) OR "secondaryEntityId" = ANY(${uuidArrayParam(records)}))`,
  );
}

async function removeResearchDuplicates(
  tx: Database,
  kind: "product" | "vendor",
  match: ReturnType<typeof sql>,
) {
  const query = repositoryQueries(tx);
  const owned = await query.execute<{ ids: string[] }>(sql`
    UPDATE "NeedsYouQuestion" SET status = ${"dismissed"}, "updatedAt" = now()
    WHERE "clusterKey" IN (${RESEARCH_DUPLICATE_CLUSTER}, ${PHOTO_PURCHASE_DUPLICATE_CLUSTER})
      AND "primaryEntity" = ${kind}
      AND status = ${"open"} AND ${match}
    RETURNING ARRAY["primaryEntityId"::text, "secondaryEntityId"::text] AS ids`);
  const ids = [...new Set(owned.rows.flatMap((row) => row.ids))];
  if (ids.length) {
    await query.execute(sql`DELETE FROM "DataException" d
      WHERE d."entityId" = ANY(${uuidArrayParam(canonicalUuids(ids))}) AND d."entityKind" = ${kind}
        AND d.reason = ${researchDuplicateReason}
        AND NOT ${openResearchDuplicateSql(sql`d."entityKind"`, sql`d."entityId"`)}`);
    await publishQualitySnapshots(tx, {
      kind,
      ids,
      rows: await prepareQualityPublications(tx, kind, ids),
    });
  }
}
