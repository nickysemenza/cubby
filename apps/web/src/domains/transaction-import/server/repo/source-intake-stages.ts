import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";
import type { RecordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { bankDecisionSubjects } from "~/domains/financial-transaction/server/policy/bank-reconciliation";
import {
  conflictReceipts,
  monarchPayloadDescriptions,
  type FrozenFacts,
  type Identity,
  resolveRawDescription,
  legacyRawDescription,
  type MintedObservationRef,
  type ObservationRef,
  type OwnerRef,
  type PreparedRow,
  type SourceIntakeLoaded,
  type SourceIntakePlan,
} from "~/domains/transaction-import/server/policy/source-intake-plan";
import { sourceTransactionRecordExternalId } from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import {
  sourceObservationColumns,
  sourceObservationsForPage,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import type { DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { acquireMoneyScope } from "~/server/db/money-lock";
import {
  sourceTransactionRecord,
  transactionImport,
  transactionImportRecord,
  financialEvidenceAlias,
  financialTransaction,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import {
  assertNotFuture,
  constraintViolation,
} from "~/server/errors/app-error";
import {
  logAuditEntries,
  type AuditEntryInput,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import { evidenceAuditEntries } from "./intake-audit";
import { upsertTransactionImportRecords } from "./transaction-import-record-writer";

const consolidatedProof = z.object({ kind: z.literal("consolidated") });

const identityKey = (identity: {
  kind: z.infer<typeof sourceOccurrenceIdentityKind>;
  scope: string;
  providerId: string | null;
  position: number | null;
}) =>
  JSON.stringify([
    identity.kind,
    identity.scope,
    identity.providerId,
    identity.position,
  ]);
const storedIdentity = (
  owner: typeof sourceTransactionRecord.$inferSelect,
) => ({
  kind: owner.identityKind!,
  scope: owner.identityScope!,
  providerId: owner.providerIdentity,
  position: owner.physicalPosition,
});

function provenIdentity(
  source: string,
  fingerprint: string,
  row: RecordSourceTransactionRecordsInput["rows"][number],
): Identity | null {
  if (source === "monarch" && row.providerTransactionId)
    return {
      kind: "provider",
      scope: "provider:monarch",
      providerId: row.providerTransactionId,
      position: null,
    };
  if (row.rowPosition !== undefined)
    return {
      kind: "positioned",
      scope: `collection:${fingerprint}`,
      providerId: null,
      position: row.rowPosition,
    };
  return null;
}

/** Frozen tuple for fact equality only; the migration emits these exact JSON bytes independently. */
const factTuple = (
  source: string,
  row: RecordSourceTransactionRecordsInput["rows"][number],
) => [
  source,
  row.providerTransactionId ?? null,
  row.providerAccountId ?? null,
  row.accountDescriptor,
  row.statementDate,
  moneyToMinor(row.providerAmount).toString(),
  moneyToMinor(-row.providerAmount).toString(),
  row.merchant,
  row.rawDescription,
  row.sourceCategory,
  row.providerStatus,
  row.providerNotes,
];

async function freezeFacts(
  source: string,
  row: RecordSourceTransactionRecordsInput["rows"][number],
  identity: Identity | null,
): Promise<FrozenFacts> {
  const facts = await sha256Hex(JSON.stringify(factTuple(source, row)));
  return {
    row,
    factFingerprint: facts,
    requestFingerprint: await sha256Hex(
      canonicalJson({
        factFingerprint: facts,
        providerData: row.providerData ?? null,
      }),
    ),
    externalId: `v3:${await sha256Hex(JSON.stringify([source, "observation", identity ? identityKey(identity) : null, facts]))}`,
    legacyExternalId: sourceTransactionRecordExternalId({
      source,
      account: row.accountDescriptor,
      date: row.statementDate,
      amount: row.providerAmount,
      originalStatement: row.rawDescription,
    }),
  };
}

export async function prepareRows(
  input: RecordSourceTransactionRecordsInput,
): Promise<PreparedRow[]> {
  const { source, fingerprint, coverage } = input.import;
  if (
    coverage &&
    input.rows.some(
      (row) =>
        (row.providerAccountId ?? row.accountDescriptor) !== coverage.account ||
        row.statementDate < coverage.from ||
        row.statementDate > coverage.to,
    )
  )
    constraintViolation(
      "Every observation must belong to the declared account and date window.",
    );
  const rows = await Promise.all(
    input.rows.map(async (rawRow) => {
      const described = resolveRawDescription({
        rawDescription: rawRow.rawDescription,
        providerData: rawRow.providerData,
      });
      const payloadDescriptions = monarchPayloadDescriptions(source, rawRow);
      const identity = provenIdentity(source, fingerprint, rawRow);
      const freeze = (rawDescription: string) =>
        freezeFacts(source, { ...rawRow, rawDescription }, identity);
      const originalSupplied = rawRow.rawDescription.trim().length > 0;
      const canonical =
        payloadDescriptions?.preferred ??
        (source === "monarch" && !originalSupplied ? "" : described);
      const frozen = await freeze(canonical);
      // A retained collection can replay its original fingerprint without rewriting it.
      const legacyDescription = legacyRawDescription(rawRow);
      const submitted = await Promise.all(
        [
          ...new Set([
            rawRow.rawDescription,
            legacyDescription,
            described,
            payloadDescriptions?.cleansed ?? null,
          ]),
        ]
          .filter((text): text is string => text !== null && text !== canonical)
          .map(freeze),
      );
      return {
        ...frozen,
        identity,
        key: identity
          ? identityKey(identity)
          : JSON.stringify(["retained", frozen.factFingerprint]),
        submitted,
      };
    }),
  );
  if (new Set(rows.map((row) => row.key)).size !== rows.length)
    constraintViolation(
      "One collection cannot contain contradictory or repeated versions of one proven provider identity.",
    );
  return rows;
}

/**
 * New observations (including fresh anchor rows with minted ids) in one kernel append.
 */
async function appendIntake(
  tx: DrizzleTransaction,
  observations: Omit<
    typeof sourceTransactionRecord.$inferInsert,
    "shortcode"
  >[],
) {
  if (!observations.length) return [];
  return insertManyWithShortcode(tx, "sourceTransactionRecord", observations);
}

/**
 * The money scope one intake commits under. Intake changes only its source's
 * evidence and heads, so intakes of one source serialize on that source while
 * acceptance, merges and account restructuring (exclusive `cubby:money`)
 * exclude it whole. Accounts are not scope keys: intake only stamps a missing
 * `accountId` on its own heads, which no scoped writer reads.
 */
export const sourceIntakeMoneyScopes = (
  input: RecordSourceTransactionRecordsInput,
) => [`source:${input.import.source}`];

/**
 * Intake changes evidence/head state only. Unknown revision order never
 * changes accepted money. A dry run (`lock: false`) reads the same state
 * without the money scope or row locks, so a preview never waits on writers.
 */
export async function lockAndLoadSourceIntake(
  tx: DrizzleTransaction,
  input: RecordSourceTransactionRecordsInput,
  prepared: PreparedRow[],
  { lock = true }: { lock?: boolean } = {},
): Promise<SourceIntakeLoaded> {
  const query = unwrapDb(tx);
  const { source } = input.import;
  if (lock) await acquireMoneyScope(tx, sourceIntakeMoneyScopes(input));
  const [existingBatch] = await query
    .select()
    .from(transactionImport)
    .where(
      and(
        eq(transactionImport.source, source),
        eq(transactionImport.fingerprint, input.import.fingerprint),
      ),
    )
    .limit(1);
  if (existingBatch?.deletedAt)
    constraintViolation(
      "This original collection is tombstoned; its fingerprint remains reserved.",
    );
  const observedAt = input.import.observedAt
    ? new Date(input.import.observedAt)
    : (existingBatch?.observedAt ?? new Date());
  // A future observation time would make every later real observation
  // compare as older. Retained collections replay their stored time.
  if (!existingBatch) assertNotFuture("observedAt", observedAt);
  if (
    existingBatch &&
    (existingBatch.observedAt.getTime() !== observedAt.getTime() ||
      existingBatch.rowCountDeclared !== input.import.rowCountDeclared ||
      canonicalJson(jsonSnapshot.parse(existingBatch.coverage)) !==
        canonicalJson(input.import.coverage ?? null))
  )
    constraintViolation(
      "A collection's observation time, count and scope are immutable; resume its exact retained request.",
    );
  const members = existingBatch
    ? await query
        .select({
          membership: transactionImportRecord,
          observation: sourceTransactionRecord,
          legacyAlias: sql<
            string | null
          >`(SELECT retained.value FROM "FinancialEvidenceAlias" retained
        WHERE retained."observationId"=${sourceTransactionRecord.id} AND retained.value LIKE 'v1:%' ORDER BY retained.id LIMIT 1)`,
        })
        .from(transactionImportRecord)
        .innerJoin(
          sourceTransactionRecord,
          eq(
            sourceTransactionRecord.id,
            transactionImportRecord.statementRowId,
          ),
        )
        .where(eq(transactionImportRecord.importId, existingBatch.id))
    : [];
  const providerIds = [
    ...new Set([
      ...prepared.flatMap((row) =>
        row.identity?.providerId ? [row.identity.providerId] : [],
      ),
      ...input.confirmedWithdrawals,
    ]),
  ];
  // Provider identities match through `providerIds`; their shared scope
  // (`provider:monarch`) would load the source's whole history. A positioned
  // scope names one collection, so it stays bounded by that collection.
  const scopes = [
    ...new Set(
      prepared.flatMap((row) =>
        row.identity?.kind === "positioned" ? [row.identity.scope] : [],
      ),
    ),
  ];
  const preparedKeys = new Set(prepared.map((row) => row.key));
  // An unambiguous legacy reference within this source joins re-exports.
  const positioned = prepared.filter(
    (row) => row.identity?.kind === "positioned",
  );
  const incomingAliases = requestedRows(
    positioned.map((row) => ({
      key: row.key,
      reference: row.legacyExternalId,
    })),
    { key: "text", reference: "text" },
    "incoming",
  );
  const aliasMatches = positioned.length
    ? (
        await query.execute<{ key: string; owner: string }>(sql`
    WITH unique_incoming AS (SELECT min(key) AS key, reference FROM ${incomingAliases.from} GROUP BY reference HAVING count(*) = 1),
    candidates AS (
      SELECT i.key, o.id AS owner FROM unique_incoming i
      JOIN "FinancialEvidenceAlias" a ON a.source=${source} AND a.value=i.reference
      JOIN "SourceTransactionRecord" r ON r.id=a."observationId" AND ${notDeleted("r")}
      JOIN "SourceTransactionRecord" o ON o.id=r."eventId" AND o."retiredAt" IS NULL
        AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
      WHERE r."batchId" IS DISTINCT FROM ${existingBatch?.id ?? null}::uuid
      GROUP BY i.key, o.id
    )
    SELECT min(key) AS key, min(owner::text) AS owner FROM candidates GROUP BY key HAVING count(*)=1
  `)
      ).rows
    : [];
  const aliasOwnerIds = aliasMatches.map((match) => match.owner);
  const memberOwnerIds = members.map((member) => member.observation.eventId);
  const possibleOwners = await query
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.source, source),
        isNotNull(sourceTransactionRecord.identityKind),
        or(
          sql`false`,
          aliasOwnerIds.length || memberOwnerIds.length
            ? sql`${sourceTransactionRecord.id} = ANY(${uuidArrayParam([...aliasOwnerIds, ...memberOwnerIds])})`
            : undefined,
          scopes.length
            ? inArray(sourceTransactionRecord.identityScope, scopes)
            : undefined,
          providerIds.length
            ? inArray(sourceTransactionRecord.providerIdentity, providerIds)
            : undefined,
        ),
      ),
    );
  const redirectIds = possibleOwners.flatMap((owner) =>
    consolidatedProof.safeParse(owner.identityProof).success &&
    owner.supersededByEventId
      ? [owner.supersededByEventId]
      : [],
  );
  if (redirectIds.length)
    possibleOwners.push(
      ...(await query
        .select()
        .from(sourceTransactionRecord)
        .where(inArray(sourceTransactionRecord.id, redirectIds))),
    );
  const byKey = new Map(
    possibleOwners.map((owner) => [identityKey(storedIdentity(owner)), owner]),
  );
  const relevant = possibleOwners.filter(
    (owner) =>
      preparedKeys.has(identityKey(storedIdentity(owner))) ||
      input.confirmedWithdrawals.includes(owner.providerIdentity ?? "") ||
      redirectIds.includes(owner.id) ||
      aliasOwnerIds.includes(owner.id) ||
      memberOwnerIds.includes(owner.id),
  );
  const targetIds = [
    ...new Set(
      relevant.flatMap((owner) =>
        owner.acceptedTransactionId ? [owner.acceptedTransactionId] : [],
      ),
    ),
  ];
  const lockedQuery = relevant.length
    ? query
        .select()
        .from(sourceTransactionRecord)
        .where(
          and(
            isNotNull(sourceTransactionRecord.identityKind),
            or(
              inArray(
                sourceTransactionRecord.id,
                relevant.map((owner) => owner.id),
              ),
              targetIds.length
                ? inArray(
                    sourceTransactionRecord.acceptedTransactionId,
                    targetIds,
                  )
                : undefined,
            ),
          ),
        )
        .orderBy(sourceTransactionRecord.id)
    : null;
  const locked = lockedQuery
    ? lock
      ? await lockedQuery.for("update")
      : await lockedQuery
    : [];
  for (const owner of locked) {
    if (
      relevant.some(
        (before) =>
          before.id === owner.id &&
          before.acceptedTransactionId !== owner.acceptedTransactionId,
      )
    )
      constraintViolation(
        "Accepted ownership changed before the source lock; retry intake.",
      );
    if (owner.source === source)
      byKey.set(identityKey(storedIdentity(owner)), owner);
  }
  for (const reservation of locked) {
    if (consolidatedProof.safeParse(reservation.identityProof).success) {
      const survivor = locked.find(
        (owner) => owner.id === reservation.supersededByEventId,
      );
      if (!survivor)
        return constraintViolation(
          "A consolidated source reservation has no survivor.",
        );
      if (survivor.retiredAt || survivor.source !== reservation.source)
        constraintViolation(
          "A consolidated source reservation has no current survivor.",
        );
      byKey.set(identityKey(storedIdentity(reservation)), survivor);
    }
  }
  // A retained membership remains authoritative even if later exports make its alias ambiguous.
  for (const incoming of positioned) {
    const member = members.find(
      (item) => item.membership.rowPosition === incoming.identity?.position,
    );
    const owner =
      member &&
      locked.find((candidate) => candidate.id === member.observation.eventId);
    if (owner) byKey.set(incoming.key, owner);
  }
  for (const match of aliasMatches) {
    const owner = locked.find((candidate) => candidate.id === match.owner);
    if (
      !byKey.has(match.key) &&
      owner &&
      !owner.retiredAt &&
      !owner.withdrawnAt &&
      !owner.supersededByEventId
    )
      byKey.set(match.key, owner);
  }
  if (lock && existingBatch)
    await query
      .select({ id: transactionImport.id })
      .from(transactionImport)
      .where(eq(transactionImport.id, existingBatch.id))
      .for("update");
  const ownerIds = locked.map((owner) => owner.id);
  const retained = ownerIds.length
    ? await query
        .select()
        .from(sourceTransactionRecord)
        .where(inArray(sourceTransactionRecord.eventId, ownerIds))
        .orderBy(sourceTransactionRecord.createdAt, sourceTransactionRecord.id)
    : [];
  // The choices that outrank these rows: a replaced observation, and the
  // account booking reads, newest first across its subjects.
  const choices = retained.length
    ? await query
        .select()
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.channel, "assignment"),
            or(
              and(
                inArray(
                  decisionCurrentState.subject,
                  retained.map((row) => `sourceObservation:${row.id}`),
                ),
                eq(decisionCurrentState.slot, "supersededByObservationId"),
                eq(decisionCurrentState.kind, "set"),
              ),
              and(
                inArray(
                  decisionCurrentState.subject,
                  retained.flatMap((row) =>
                    bankDecisionSubjects({
                      ownerId: row.eventId,
                      recordId: row.id,
                      acceptedTransactionId: row.acceptedTransactionId,
                    }),
                  ),
                ),
                eq(decisionCurrentState.slot, "accountId"),
              ),
            ),
          ),
        )
        .orderBy(
          desc(decisionCurrentState.at),
          desc(decisionCurrentState.decisionId),
        )
    : [];
  const superseded = new Set(
    choices
      .filter((choice) => choice.slot === "supersededByObservationId")
      .map((choice) => choice.subject),
  );
  const accepted = targetIds.length
    ? await query
        .select({
          id: financialTransaction.id,
          accountId: financialTransaction.accountId,
        })
        .from(financialTransaction)
        .where(
          and(
            inArray(financialTransaction.id, targetIds),
            notDeleted(financialTransaction),
          ),
        )
    : [];
  return {
    source,
    existingBatch,
    observedAt,
    members,
    byKey,
    locked,
    retained,
    supersededIds: new Set(
      retained
        .filter((row) => superseded.has(`sourceObservation:${row.id}`))
        .map((row) => row.id),
    ),
    accountDecisions: choices.filter((choice) => choice.slot === "accountId"),
    acceptedAccountIds: new Map(
      accepted.map((charge) => [charge.id, charge.accountId]),
    ),
  };
}

/** Execute the plan's writes in order; nothing here decides what to write. */
export async function applySourceIntake(
  tx: DrizzleTransaction,
  actor: ActorContext,
  plan: SourceIntakePlan,
) {
  const query = unwrapDb(tx);
  let batchId = plan.receipt.batchId;
  const mintedOwners = new Map<
    string,
    typeof sourceTransactionRecord.$inferSelect
  >();
  let createdObservations: (typeof sourceTransactionRecord.$inferSelect)[] = [];
  let afterOwners: (typeof sourceTransactionRecord.$inferSelect)[] = [];
  let memberships: (typeof transactionImportRecord.$inferInsert)[] = [];
  // One audit insert for the whole intake.
  const audits: AuditEntryInput[] = [];
  const mintedIds = new Map<
    string,
    (typeof sourceTransactionRecord.$inferSelect)["id"]
  >();
  const requireBatch = () =>
    batchId ?? constraintViolation("The collection batch is missing.");
  const ownerId = (ref: OwnerRef) =>
    "minted" in ref ? mintedIds.get(ref.minted)! : ref.id;
  const owner = (ref: OwnerRef) =>
    "minted" in ref ? mintedOwners.get(ref.minted)! : ref;
  const mintedObservation = ({ minted }: MintedObservationRef) =>
    createdObservations.find(
      (saved) =>
        saved.eventId === ownerId(minted.owner) &&
        saved.factFingerprint === minted.factFingerprint,
    )!;
  const observationId = (ref: ObservationRef) =>
    "id" in ref ? ref.id : mintedObservation(ref).id;
  for (const write of plan.writes) {
    switch (write.kind) {
      case "ensure_source":
        await ensureExternalSources(tx, [write.source]);
        break;
      case "insert_batch":
        batchId = (
          await insertWithShortcode(tx, "transactionImport", write.values)
        ).id;
        break;
      case "insert_observations": {
        const rowsToInsert = write.rows.map(
          ({ owner: ref, anchor, values }) => {
            if (anchor) {
              const id = parseEntityId(
                "sourceTransactionRecord",
                crypto.randomUUID(),
              );
              mintedIds.set(anchor.key, id);
              return {
                ...values,
                ...anchor.values,
                id,
                eventId: id,
                batchId: requireBatch(),
                physicalImportId: anchor.positionedInBatch
                  ? requireBatch()
                  : null,
              };
            }
            return {
              ...values,
              batchId: requireBatch(),
              eventId: ownerId(ref),
            };
          },
        );
        createdObservations = await appendIntake(tx, rowsToInsert);
        for (const created of createdObservations) {
          if (created.id === created.eventId && created.identityKind)
            mintedOwners.set(identityKey(storedIdentity(created)), created);
        }
        if (createdObservations.length) {
          await query.insert(financialEvidenceAlias).values(
            createdObservations.flatMap((observation) => {
              const planned = write.rows.find(
                (row) =>
                  ownerId(row.owner) === observation.eventId &&
                  row.factFingerprint === observation.factFingerprint,
              )!;
              return [
                { kind: "externalId", value: planned.aliases.externalId },
                {
                  kind: "legacyExternalId",
                  value: planned.aliases.legacyExternalId,
                },
              ].map((alias) => ({
                ...alias,
                source: planned.values.source,
                observationId: observation.id,
                eventId: observation.eventId,
                provenanceKey: `observation:${observation.id}:${alias.kind}`,
                provenance: { kind: "source_observation" },
                scopeEvidence: planned.aliases.scopeEvidence,
              }));
            }),
          );
        }
        break;
      }
      case "update_heads": {
        const requestedChanges = requestedRows(
          write.changes.map((change) => ({
            id: ownerId(change.owner),
            head: change.head ? observationId(change.head) : null,
            account_id: change.accountId,
            state: change.reviewState,
            observed: change.lastObservedAt.toISOString(),
            version: change.version,
          })),
          {
            id: "uuid",
            head: "uuid",
            account_id: "uuid",
            state: "text",
            observed: "text",
            version: "int",
          },
          "change",
        );
        afterOwners = await query
          .update(sourceTransactionRecord)
          .set({
            currentObservationId: sql`change.head`,
            accountId: sql`COALESCE(${sourceTransactionRecord.accountId}, change.account_id)`,
            reviewState: sql`change.state`,
            lastObservedAt: sql`change.observed::timestamp`,
            version: sql`change.version`,
          })
          .from(requestedChanges.from)
          .where(eq(sourceTransactionRecord.id, sql`change.id`))
          .returning();
        break;
      }
      case "upsert_memberships": {
        memberships = write.rows.map((row) => ({
          importId: requireBatch(),
          statementRowId: observationId(row.observation),
          rowPosition: row.rowPosition,
          requestFingerprint: row.requestFingerprint,
        }));
        await upsertTransactionImportRecords(tx, memberships);
        break;
      }
      case "audit_occurrences": {
        const beforeIds = new Set(write.before.map((row) => row.id));
        audits.push(
          ...evidenceAuditEntries(
            "sourceTransactionRecord",
            write.before,
            afterOwners.filter((row) => beforeIds.has(row.id)),
          ),
        );
        break;
      }
      case "audit_new_observations": {
        const newIds = createdObservations.map((row) => row.id);
        if (newIds.length)
          audits.push(
            ...evidenceAuditEntries(
              "sourceTransactionRecord",
              [],
              await query
                .select(sourceObservationColumns)
                .from(
                  sql`${sourceObservationsForPage(newIds)} "SourceTransactionRecord"`,
                ),
            ),
          );
        break;
      }
      case "complete_batch":
        await query
          .update(transactionImport)
          .set({ completedAt: new Date() })
          .where(eq(transactionImport.id, requireBatch()));
        break;
      case "withdraw_occurrence": {
        const updated = await query
          .update(sourceTransactionRecord)
          .set({
            withdrawnAt: write.at,
            withdrawalImportId: requireBatch(),
            lastObservedAt: write.at,
            version: sql`${sourceTransactionRecord.version} + 1`,
          })
          .where(eq(sourceTransactionRecord.id, write.owner.id))
          .returning();
        audits.push(
          ...evidenceAuditEntries(
            "sourceTransactionRecord",
            [write.owner],
            updated,
          ),
        );
        break;
      }
      case "record_change":
        await recordChange(tx, { kind: "source", categories: [] });
        break;
      case "audit_batch": {
        const [afterBatch] = await query
          .select()
          .from(transactionImport)
          .where(eq(transactionImport.id, requireBatch()));
        const received = memberships
          .filter(
            (member) => !write.priorMemberIds.includes(member.statementRowId),
          )
          .map((member) => member.statementRowId);
        if (afterBatch)
          audits.push(
            ...evidenceAuditEntries(
              "transactionImport",
              write.before
                ? [
                    received.length
                      ? { ...write.before, records: [] }
                      : write.before,
                  ]
                : [],
              [
                received.length
                  ? { ...afterBatch, records: received }
                  : afterBatch,
              ],
            ),
          );
        break;
      }
      case "refuse":
        return constraintViolation(write.message);
      default: {
        const unreachable: never = write;
        throw new Error(
          `Unplanned intake write ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }
  await logAuditEntries(tx, actor, audits);
  const { outcome } = plan;
  return {
    ...plan.receipt,
    batchId: requireBatch(),
    batchCreated: outcome.batchCreated,
    rowCountStored: outcome.rowCountStored,
    completed: outcome.completed,
    withdrawn: outcome.withdrawn,
    occurrenceCodes: [
      ...new Set([
        ...outcome.chosenOwners.map((ref) => owner(ref).shortcode),
        ...outcome.withdrawalCodes,
      ]),
    ],
    conflicts: conflictReceipts(outcome.conflicts, {
      event: (ref) => owner(ref).shortcode,
      observation: (ref) => mintedObservation(ref).shortcode,
    }),
  };
}
