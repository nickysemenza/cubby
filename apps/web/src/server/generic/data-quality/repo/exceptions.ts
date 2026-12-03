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
} from "@cubby/schemas/identifiers";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { parseShortcode } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import type { dataQualityContract } from "~/contracts/data-quality.contract";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { dataExceptionRecord, email } from "~/server/db/schema";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { assertMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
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
} from "~/server/generic/data-quality/repo/exception-reasons";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  householdWrite,
  reconcileNow,
  recordSubject,
} from "~/server/kernel/api";
import { enterHouseholdGate } from "~/server/kernel/gate";
import {
  publishWorkGap,
  researchDuplicateScope,
} from "~/server/kernel/work-publication";

import { storedEntryFor } from "./entry";
import { loadDataQualities } from "./hydrate";
import { checksOf } from "./sql";
import {
  evaluateLiveQuality,
  prepareQualityPublications,
  publishQualitySnapshots,
} from "./stored";

const storedException = (row: {
  check: string;
  reason: string;
  note: string;
}) =>
  dataException.parse({ check: row.check, reason: row.reason, note: row.note });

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
  const runId =
    researchWait && input.run
      ? await resolveOrThrow(db, "run", input.run)
      : null;
  const checkedAt =
    researchWait && input.checkedAt ? new Date(input.checkedAt) : new Date();
  const moneyCheck =
    entityKind === "purchase" &&
    (input.check === "paperwork_mismatch" ||
      input.check === "settlement_mismatch");

  await withTransaction(db, async (tx) => {
    if (moneyCheck || researchWait) await enterHouseholdGate(tx);
    const source = databaseForTransaction(tx);
    if (runId)
      await assertMemberSessionAssignment(source, actor, runId, entityKind, id);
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
    if (delegated) {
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
      if (checkedAt.getTime() > Date.now())
        throw createAppError(
          "RECORD_WORK_STALE",
          "The evidence read time is in the future.",
        );
      await assertRecordWorkUnchanged(
        source,
        [{ entity: entityKind, id }],
        checkedAt,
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
    const note = delegated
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
        })
        .onConflictDoUpdate({
          target: [dataExceptionRecord.entityId, dataExceptionRecord.check],
          set: {
            reason: input.reason,
            note,
            updatedAt: now,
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
      await reconcileNow(databaseForTransaction(tx), [
        { kind: "purchaseEvent", key: `work:purchase:${id}` },
      ]);
    const changes = computeChanges(
      { dataExceptions: current },
      { dataExceptions: next },
      ["dataExceptions"],
    );
    if (changes && isAuditableEntity(entityKind)) {
      await logAuditEntry(tx, actor, {
        entityKind,
        entityId: id,
        action: "update",
        changes,
      });
    }
    if (
      researchWait ||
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
    if (runId && researchWait) {
      const fingerprint = await sha256Hex(
        JSON.stringify([id, input.check, input.reason, note]),
      );
      await insertOperation(
        tx,
        {
          runId,
          operationId: `research-wait:${fingerprint}`,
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
  requireMemberControl(actor);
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
  const runId = input.run ? await resolveOrThrow(db, "run", input.run) : null;
  return householdWrite(db, async (tx) => {
    const id = await resolveLiveShortcode(tx, input.record, kind);
    const candidate = await resolveLiveShortcode(tx, input.candidate, kind);
    if (!id || !candidate || id === candidate) throw refuse();
    if (runId) await assertMemberSessionAssignment(tx, actor, runId, kind, id);
    const subject = recordSubject(kind, id);
    const other = recordSubject(kind, candidate);
    const [first, second] = [subject, other].sort();
    const result = await repositoryQueries(tx).execute<{ kind: string }>(sql`
      SELECT kind FROM "Decision" WHERE channel = ${"identity"} AND subject = ${first}
        AND slot = ${second} ORDER BY at DESC, id DESC LIMIT 1`);
    if (result.rows[0]?.kind && result.rows[0].kind !== "release")
      return { offered: false };

    const scope = researchDuplicateScope(subject, other);
    const [quality] = await prepareQualityPublications(tx, kind, [id]);
    await publishWorkGap(tx, scope, {
      kind: "decision",
      actor: "you",
      workClass: "member_hold",
      holdKind: "duplicate",
      input: `Review a possible duplicate. ${input.note}`,
      since: null,
      until: null,
      inputHash: null,
      actions: [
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
      (check) => quality?.checks[check] === "gap" && dataCheckExemptible[check],
    );
    const queries = repositoryQueries(tx);
    if (quality && pending.length) {
      const note = input.note;
      await queries
        .insert(dataExceptionRecord)
        .values(
          pending.map((check) => ({
            entityId: id,
            entityKind: kind,
            check,
            reason: researchDuplicateReason,
            note,
          })),
        )
        .onConflictDoUpdate({
          target: [dataExceptionRecord.entityId, dataExceptionRecord.check],
          set: { reason: researchDuplicateReason, note, updatedAt: new Date() },
        });
      await publishQualitySnapshots(tx, { kind, ids: [id], rows: [quality] });
    }
    if (runId)
      await insertOperation(
        getDb(tx),
        {
          runId,
          operationId: `research-duplicate:${id}:${candidate}`,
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

export async function resolveResearchDuplicate(
  tx: Database,
  kind: "product" | "vendor",
  subject: string,
  other: string,
) {
  const scope = researchDuplicateScope(subject, other);
  const owned = await repositoryQueries(tx).execute<{ ids: string[] }>(sql`
    DELETE FROM "ScopeState"
    WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key} AND rules = 'work-publication'
    RETURNING ARRAY[split_part(gaps #>> '{0,actions,0,subject}', ':', 2),
      split_part(gaps #>> '{0,actions,0,field}', ':', 2)] AS ids`);
  const ids = owned.rows.flatMap((row) => row.ids);
  if (ids.length)
    await publishQualitySnapshots(tx, {
      kind,
      ids,
      rows: await prepareQualityPublications(tx, kind, ids),
    });
}
