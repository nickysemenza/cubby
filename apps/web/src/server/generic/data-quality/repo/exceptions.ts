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
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { parseShortcode } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import type { dataQualityContract } from "~/contracts/data-quality.contract";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { dataExceptionRecord, email, entityIdentity } from "~/server/db/schema";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { verifyMemberSessionRun } from "~/server/domains/run/repo/member-session";
import {
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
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
import { householdWrite, reconcileNow } from "~/server/kernel/api";
import { recordSubject } from "~/server/kernel/declare";
import { enterHouseholdGate } from "~/server/kernel/gate";
import {
  publishWorkGap,
  researchDuplicateScope,
  RESEARCH_DUPLICATE_SCOPE,
  livePublishedPair,
} from "~/server/kernel/work-publication";

import { storedEntryFor } from "./entry";
import { loadDataQualities } from "./hydrate";
import { checksOf, currentQualityException } from "./sql";
import {
  evaluateLiveQuality,
  prepareQualityPublications,
  publishQualitySnapshots,
} from "./stored";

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
  const researchAssignment = researchWait ? runId : null;
  const moneyCheck =
    entityKind === "purchase" &&
    (input.check === "paperwork_mismatch" ||
      input.check === "settlement_mismatch");

  await withTransaction(db, async (tx) => {
    if (moneyCheck || researchWait || researchCheck || runId)
      await enterHouseholdGate(tx);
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
    ).map(storedException);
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
        WHERE original.id = ${id} LIMIT 1`,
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
        current.some((item) => item.check === input.check) ||
        state === "gap" ||
        state === "waived";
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
    const next =
      "reason" in input
        ? [
            ...retained,
            {
              check: input.check,
              reason: input.reason,
              note,
            },
          ]
        : retained;
    await tx.execute(
      sql`UPDATE ${table} SET "updatedAt" = ${now} WHERE ${table.id} = ${id}`,
    );
    await recordChange(tx, { kind: "source", categories: [entityKind] });
    if (moneyCheck)
      await reconcileNow(
        databaseForTransaction(tx),
        [{ kind: "purchaseEvent", key: `work:purchase:${id}` }],
        { revive: actor },
      );
    const changes = computeChanges(
      { dataExceptions: current },
      { dataExceptions: next },
      ["dataExceptions"],
    );
    if ((changes || researchAssignment) && isAuditableEntity(entityKind)) {
      await logAuditEntry(tx, actor, {
        entityKind,
        entityId: id,
        action: "update",
        changes: {
          ...(changes ?? { dataExceptions: { from: current, to: next } }),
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
    !(await currentMemberLedgerParty(db, actor))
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
  return householdWrite(db, async (tx) => {
    const id = await resolveLiveShortcode(tx, input.record, kind);
    const candidate = await resolveLiveShortcode(tx, input.candidate, kind);
    if (!id || !candidate || id === candidate) throw refuse();
    const operationId = `research-duplicate:${id}`;
    const assignedAt = await verifyOptionalResearchRun(tx, actor, runId);
    const delegated = piPublicationCheck();
    if (actor.agentId?.startsWith("pi:") && !delegated) throw refuse();
    await delegated?.([id]);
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
    if (
      !(await publishResearchPair(tx, kind, id, candidate, input.note, actor))
    )
      return { offered: false };
    const scope = researchDuplicateScope(
      recordSubject(kind, id),
      recordSubject(kind, candidate),
    );
    if (runId)
      await insertOperation(
        getDb(tx),
        {
          runId,
          operationId,
          kind: "member_session_evidence",
          inputFingerprint: scope.key,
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

async function currentPairDecision(
  tx: Database,
  kind: "product" | "vendor",
  id: string,
  candidate: string,
) {
  const result = await repositoryQueries(tx).execute<{
    kind: string;
    id: string;
  }>(sql`
      WITH RECURSIVE aliases(root, id) AS (
        VALUES (1, ${id}::uuid), (2, ${candidate}::uuid)
        UNION
        SELECT aliases.root, e.id FROM aliases JOIN "Entity" e ON e."mergedIntoId" = aliases.id AND e.kind = ${kind}
      )
      SELECT d.kind, d.id::text FROM "Decision" d
      JOIN aliases a ON d.subject = ${kind} || ':' || a.id::text
      JOIN aliases b ON d.slot = ${kind} || ':' || b.id::text AND a.root <> b.root
      WHERE d.channel = ${"identity"} ORDER BY d.at DESC, d.id DESC LIMIT 1`);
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
  const scope = researchDuplicateScope(subject, other);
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
  const records = pair.flatMap((row) => (row.shortcode ? [row.shortcode] : []));
  if (records.length !== 2) return false;
  await publishWorkGap(tx, scope, {
    kind: "decision",
    actor: "you",
    workClass: "member_hold",
    holdKind: "duplicate",
    cause: "researchDuplicate.review",
    roster: "stable",
    ...(brandOnly && { cohort: "brand_collision" }),
    input: `Review a possible duplicate. ${note}`,
    since: null,
    until: null,
    inputHash: null,
    actions: [
      {
        channel: "identity",
        kind: "same",
        subject,
        field: other,
        value: {
          researchMerge: {
            entity: kind,
            records,
          },
        },
        label: "Review merge",
      },
      {
        channel: "identity",
        kind: "distinct",
        subject,
        field: other,
        label: "Keep the records separate",
      },
    ],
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
      .where(
        and(
          eq(dataExceptionRecord.entityId, id),
          inArray(dataExceptionRecord.check, pending),
        ),
      );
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
    const changes = computeChanges(
      { dataExceptions: storedBefore.map(storedException) },
      {
        dataExceptions: pending.map((check) => ({
          check,
          reason: researchDuplicateReason,
          note,
        })),
      },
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
  return true;
}

export async function resolveResearchDuplicate(
  tx: Database,
  kind: "product" | "vendor",
  subject: string,
  other: string,
) {
  const scope = researchDuplicateScope(subject, other);
  if (kind === "product") {
    const { rows } = await repositoryQueries(tx).execute<{
      subject: string;
    }>(sql`
      SELECT gaps #>> '{0,actions,0,subject}' AS subject FROM "ScopeState"
      WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
        AND gaps #>> '{0,cohort}' = 'brand_collision'`);
    if (rows[0]) {
      const id = rows[0].subject.slice("product:".length);
      const peer = (rows[0].subject === subject ? other : subject).slice(
        "product:".length,
      );
      const answer = await currentPairDecision(tx, kind, id, peer);
      if (answer?.kind === "distinct")
        await storeDistinctBrand(tx, id, answer.id);
    }
  }
  await removeResearchDuplicates(tx, kind, sql`"scopeKey" = ${scope.key}`);
}

export async function retireResearchDuplicates(
  tx: Database,
  kind: "product" | "vendor",
  ids: readonly string[],
) {
  await removeResearchDuplicates(
    tx,
    kind,
    sql`EXISTS (SELECT FROM unnest(string_to_array("scopeKey", '|')) AS record(subject) WHERE record.subject = ANY(${textArrayParam(ids.map((id) => recordSubject(kind, id)))}))`,
  );
}

async function removeResearchDuplicates(
  tx: Database,
  kind: "product" | "vendor",
  match: ReturnType<typeof sql>,
) {
  const query = repositoryQueries(tx);
  const owned = await query.execute<{ scopeKey: string; ids: string[] }>(sql`
    DELETE FROM "ScopeState"
    WHERE "scopeKind" = ${RESEARCH_DUPLICATE_SCOPE} AND ${match} AND rules = 'work-publication'
    RETURNING "scopeKey", ARRAY[split_part(gaps #>> '{0,actions,0,subject}', ':', 2),
      split_part(gaps #>> '{0,actions,0,field}', ':', 2)] AS ids`);
  if (owned.rows.length) {
    const { syncWorkItemsForScopes } =
      await import("~/server/kernel/work-item-projection");
    await syncWorkItemsForScopes(
      query,
      owned.rows.map((row) => ({
        kind: RESEARCH_DUPLICATE_SCOPE,
        key: row.scopeKey,
      })),
    );
  }
  const ids = [...new Set(owned.rows.flatMap((row) => row.ids))];
  if (ids.length) {
    await query.execute(sql`DELETE FROM "DataException" d
      WHERE d."entityId" = ANY(${uuidArrayParam(canonicalUuids(ids))}) AND d."entityKind" = ${kind}
        AND d.reason = ${researchDuplicateReason} AND NOT EXISTS (
          SELECT FROM "ScopeState" held WHERE held."scopeKind" = ${RESEARCH_DUPLICATE_SCOPE}
            AND (${kind} || ':' || d."entityId"::text) = ANY(string_to_array(held."scopeKey", '|'))
            AND ${livePublishedPair(sql`held."scopeKind"`, sql`held."scopeKey"`)})`);
    await publishQualitySnapshots(tx, {
      kind,
      ids,
      rows: await prepareQualityPublications(tx, kind, ids),
    });
  }
}
