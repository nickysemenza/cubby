import type { KernelAuditProvenance } from "@cubby/schemas/kernel/machinery";
import {
  kernelStage,
  nextActor,
  resolveStage,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { withDatabaseOperationPhase } from "~/server/db/db-observability";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  evidenceBinding,
  recordKey,
  scopeState,
} from "~/server/db/kernel-schema";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  paymentNoticeCohort,
  publishBankPaymentNotice,
} from "~/server/domains/purchase-money/repo/payment-notice";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { isTransientConnectionError } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { classifyWorkFailure } from "~/server/kernel/failure";
import {
  syncWorkItemsForScopes,
  workItemConsumers,
} from "~/server/kernel/work-item-projection";

import {
  batchAsks,
  fenceBatch,
  fileBatchAsks,
  gapContent,
  hasAcceptedRecord,
  planScope,
  queueChangedFollowups,
  recordScopeFailure,
  releaseClaims,
  settleTransientBatch,
  stampScopes,
} from "./apply-planning";
import {
  batchScopeMetadata,
  changesOf,
  coalesceUpdates,
  createBatchChangeTracker,
  emptyDifference,
  indexChanges,
  isConflict,
  KernelConflict,
  KernelRefusal,
  orderedInserts,
  outcome,
  updateRecords,
  type ApplyOptions,
  type PendingPublication,
  type Plan,
  type Proposals,
} from "./apply-writes";
import { askBlockedGap, askGapState, askIsStuck, askSettled } from "./ask-gap";
import { auditApply } from "./audit";
import { insertRows, insertRowsStatement } from "./bulk-write";
import type { ClaimedScope } from "./claim";
import {
  computeBatch,
  recordEntity,
  usedInputs,
  type Computed,
} from "./compute";
import { noteKernelRoundActivity } from "./context";
import type { ColumnRef, ColumnValues, Key, Outcome, ScopeRef } from "./define";
import { addedOwnership, type Difference } from "./diff";
import { markDirty } from "./dirty";
import { recordDrifts } from "./drift-proposals";
import { newAttachments, type DriftPlan } from "./drift-ruling";
import type { Fingerprint } from "./fingerprint";
import { gapClass, isDriftGap } from "./held-gap";
import { mergeRecords, removeRecords, reviveRetiredRecords } from "./identity";
import { identityKeys } from "./identity-keys";
import {
  changedRowIndexKeys,
  membershipKeys,
  relatedMemberships,
  rowIndexKeys,
} from "./index-keys";
import {
  bindingEventKey,
  bindingFactKey,
  bindingScopeKey,
  canonicalJson,
  columnKey,
  ownerKey,
  recordOwnerKeys,
  recordSubject,
  rowKey,
  scopeId,
  scopeOwnerKey,
  tableKey,
} from "./keys";
import { isMemberSweep, keepsBaseline } from "./publication-intent";
import {
  identityProperty,
  KernelContractError,
  projectedRowFingerprint,
  rowIdentity,
} from "./reads";
import type { KernelRegistry } from "./registry";
import { acceptanceBasis } from "./scope-history";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

/** Scope states one publication statement writes. */
const STATE_PAGE = 500;

/** One coherent batch publishes against the same locked input snapshot. */
export async function applyBatch(
  tx: Database,
  registry: KernelRegistry,
  page: readonly PendingPublication[],
  options: ApplyOptions,
  proposals: Proposals,
  captureSiblings?: () => Promise<void>,
): Promise<Outcome[]> {
  const q = repositoryQueries(tx);
  const computed = page.map((item) => item.computed);
  const membershipsBefore = await relatedMemberships(
    tx,
    registry,
    indexChanges(computed, options),
  );
  const fenced = await fenceBatch(q, page);
  const ordinary = keepsBaseline(options.intent);
  const drifted = ordinary ? fenced.drifted : new Set<string>();
  const candidates = ordinary
    ? fenced.active.filter(
        ({ computed: item }) =>
          item.desired &&
          (isMemberSweep(options.intent) ||
            drifted.has(scopeId(item.scope)) ||
            proposals.has(scopeId(item.scope))),
      )
    : [];
  const shownProposals = new Map(proposals);
  const unshown = candidates.filter(({ computed: item }) => {
    if (isMemberSweep(options.intent) && !item.readBaseline) {
      shownProposals.set(scopeId(item.scope), item);
      return false;
    }
    // A proposal computed after the claim is fenced by the same `seq`.
    return !shownProposals.has(scopeId(item.scope));
  });
  if (unshown.length)
    for (const item of await computeBatch(
      q,
      registry,
      unshown[0]!.computed.reconciler,
      unshown.map(({ computed }) => computed.scope),
      { db: tx, locked: false, hideBaseline: true },
    ))
      shownProposals.set(scopeId(item.scope), item);
  const plans: Plan[] = [];
  const drifts: DriftPlan[] = [];
  const outcomes = [
    ...fenced.outcomes,
    ...(await stampScopes(
      q,
      registry,
      fenced.active.filter(({ computed }) => computed.stampOnly),
    )),
  ];
  const first = fenced.active[0]?.computed;
  if (
    first &&
    first.error !== null &&
    !isConflict(first.error) &&
    fenced.active.every(({ computed }) => computed.error === first.error) &&
    classifyWorkFailure(first.error).kind === "transient"
  ) {
    // Never write back onto a transaction whose underlying connection dropped:
    // the dead client cannot settle or commit and must abort cleanly.
    if (isTransientConnectionError(first.error)) throw first.error;
    return [
      ...outcomes,
      ...(await settleTransientBatch(
        q,
        first.reconciler,
        fenced.active.map(({ claim }) => claim),
        first.error,
      )),
    ];
  }
  for (const item of fenced.active) {
    if (item.computed.stampOnly) continue;
    if (isConflict(item.computed.error)) {
      await releaseClaims(q, [item.claim], "conflict");
      outcomes.push(outcome(item.computed.scope, "conflict"));
      continue;
    }
    if (item.computed.error !== null || !item.computed.desired) {
      await recordScopeFailure(
        q,
        item.computed.reconciler,
        item.claim,
        item.computed.error,
        workItemConsumers(registry),
      );
      outcomes.push(
        outcome(item.computed.scope, "failed", [], item.computed.error),
      );
      continue;
    }
    const id = scopeId(item.computed.scope);
    const planned = await planScope(
      tx,
      item,
      options,
      drifted,
      fenced.current.get(id),
      shownProposals.get(id),
    );
    plans.push(planned.plan);
    if (planned.proposal) drifts.push(planned.proposal);
  }
  if (!plans.length) return outcomes;
  await withDatabaseOperationPhase("apply", () =>
    recordDrifts(q, drifts, {
      memberSweep: isMemberSweep(options.intent),
      deferWorkItemSync: true,
    }),
  );
  if (drifts.some((entry) => entry.ruling === "rewrite")) {
    await wakeAfterCommit(tx);
    noteKernelRoundActivity("drifts");
  }
  const checks = options.guard
    ? await Promise.all(
        plans.map((plan) => options.guard!(tx, plan.computed, plan.diff)),
      )
    : [];
  const combined = emptyDifference();
  for (const plan of plans) {
    combined.inserts.push(...plan.diff.inserts);
    combined.updates.push(...plan.diff.updates);
    combined.removals.push(...plan.diff.removals);
    combined.rejections.push(...plan.diff.rejections);
    combined.bindingsAdd.push(...plan.diff.bindingsAdd);
    combined.bindingsRemove.push(...plan.diff.bindingsRemove);
    combined.merges.push(...plan.diff.merges);
  }
  // Taking ownership of an existing record is part of the change: a held
  // baseline publishes only attachments the scope already owns, and an
  // approval or unprotected run publishes the rest.
  const recordKeys = plans.flatMap((plan) => {
    const fresh = plan.heldBaseline
      ? new Set(newAttachments(plan.computed).map((entry) => entry.id))
      : new Set<string>();
    return addedOwnership(plan.computed, plan.diff).filter(
      (row) => row.minted || !fresh.has(row.entityId),
    );
  });
  const uniqueInserts = new Map<string, Difference["inserts"][number]>();
  for (const entry of combined.inserts) {
    const slot = `${entry.target.name}:${entry.id}`;
    const previous = uniqueInserts.get(slot);
    if (
      previous &&
      (!entry.target.coalesceCreation ||
        canonicalJson(previous.values) !== canonicalJson(entry.values))
    )
      throw new KernelContractError(
        "Two scopes declare conflicting values for one new record",
      );
    uniqueInserts.set(slot, entry);
  }
  combined.inserts = [...uniqueInserts.values()];
  const provenance = new Map<string, KernelAuditProvenance>();
  for (const { computed, match } of plans) {
    const source = {
      scope: computed.scope,
      version: computed.reconciler.version,
      inputs: usedInputs(computed),
      ...(match && { rule: match.rule }),
    };
    if (match?.receipt)
      provenance.set(
        `${match.receipt.entityKind}:${match.receipt.entityId}`,
        source,
      );
    for (const target of [
      ...computed.desired!.patches,
      ...computed.owned.map((row) => ({
        target: row.target,
        id: row.entityId,
      })),
      ...computed.desired!.records,
    ])
      if (!provenance.has(`${recordEntity(target.target)}:${target.id}`))
        provenance.set(
          `${recordEntity(target.target)}:${target.id}`,
          "provenance" in target &&
            computed.scope.kind === "fields" &&
            Object.values(target.provenance).some(
              (ref) => ref === "supported-field-fill",
            )
            ? { ...source, rule: "supported-field-fill" }
            : source,
        );
  }
  const batchChanges = createBatchChangeTracker(plans, recordKeys);
  const {
    changed,
    note: noteChanged,
    insertOwners,
    updateOwners,
    removalOwners,
  } = batchChanges;
  const discovered: ScopeRef[] = plans.flatMap((plan) => [
    ...plan.computed.desired!.emits,
  ]);
  const charge = piPublicationCheck();
  const footprint = new Set<string>();
  const entities = new Set<string>();
  const touch = (
    target: ColumnRef,
    row: ColumnValues,
    owners: Iterable<string>,
    before?: ColumnValues,
  ) => {
    noteChanged(tableKey(target.name), owners);
    for (const column of [...target.columns, ...(target.createOnly ?? [])])
      noteChanged(columnKey(target.name, column), owners);
    const id = rowIdentity(target.table, row);
    if (charge) footprint.add(id);
    noteChanged(rowKey(target.name, id), owners);
    if (target.projection !== "row")
      noteChanged(`record:${recordEntity(target)}:${String(row.id)}`, owners);
    for (const key of target.keys?.(row) ?? []) noteChanged(key, owners);
    const membership = before
      ? changedRowIndexKeys(registry, target.name, before, row)
      : rowIndexKeys(registry, target.name, row);
    for (const key of membership) noteChanged(key, owners);
    if (before) {
      for (const key of target.keys?.(before) ?? []) noteChanged(key, owners);
      discovered.push(...(target.discovers?.(before) ?? []));
    }
    discovered.push(...(target.discovers?.(row) ?? []));
    if (target.entity) entities.add(target.entity);
  };
  const writtenRows = new Map<
    Key,
    { table: PgTable; row: ColumnValues | null; owners: ReadonlySet<string> }
  >();
  await withKernelApply(
    null,
    () =>
      withDatabaseOperationPhase("apply", async () => {
        const now = new Date();
        const revivals = new Set(
          plans.flatMap(({ computed }) =>
            computed.desired!.records.flatMap((record) =>
              record.revives ? [record.id] : [],
            ),
          ),
        );
        const revived = await reviveRetiredRecords(
          tx,
          combined.inserts.filter(
            ({ target, id }) =>
              !target.entity ||
              !isShortcodeEntity(target.entity) ||
              revivals.has(id),
          ),
        );
        for (const entry of combined.inserts)
          if (revived.has(entry.id))
            touch(
              entry.target,
              {
                ...entry.values,
                [identityProperty(entry.target.table)]: entry.id,
              },
              insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            );
        const inserts = combined.inserts.filter(
          (entry) => !revived.has(entry.id),
        );
        const identityEntries = inserts.flatMap((entry) =>
          entry.target.entity && isShortcodeEntity(entry.target.entity)
            ? [
                {
                  owners:
                    insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
                  row: {
                    id: entry.id,
                    kind: entry.target.entity,
                    shortcode: entry.values.shortcode,
                    createdAt: now,
                    deletedAt: null,
                  },
                },
              ]
            : [],
        );
        const identities = identityEntries.map((entry) => entry.row);
        await insertRows(q, entityIdentity, identities);
        for (const entry of identityEntries) {
          for (const key of identityKeys(registry, [
            {
              id: entry.row.id,
              kind: entry.row.kind,
              shortcode:
                typeof entry.row.shortcode === "string"
                  ? entry.row.shortcode
                  : null,
            },
          ]))
            noteChanged(key, entry.owners);
        }
        for (const group of orderedInserts(inserts)) {
          const rows = group.map((entry) => ({
            ...entry.values,
            [identityProperty(entry.target.table)]: entry.id,
            ...(entry.target.entity ? { createdAt: now, deletedAt: null } : {}),
          }));
          await insertRows(q, group[0]!.target.table, rows);
          for (let i = 0; i < group.length; i++) {
            const entry = group[i]!;
            touch(
              entry.target,
              rows[i]!,
              insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            );
          }
        }
        await insertRows(q, recordKey, recordKeys);
        for (const row of recordKeys) {
          const owner = scopeId({ kind: row.scopeKind, key: row.scopeKey });
          for (const key of recordOwnerKeys([row])) noteChanged(key, [owner]);
        }
        combined.updates = coalesceUpdates(combined.updates);
        const updatedAt = await updateRecords(q, combined.updates);
        // Several scopes may set columns of one row; its membership is one row's.
        const published = new Map<string, Map<string, ColumnValues>>();
        for (const entry of combined.inserts) {
          const rows = published.get(entry.target.name) ?? new Map();
          rows.set(entry.id, { ...entry.values, id: entry.id });
          published.set(entry.target.name, rows);
        }
        for (const entry of combined.updates) {
          const rows = published.get(entry.target.name) ?? new Map();
          const touchedAt = updatedAt.get(`${entry.target.name}:${entry.id}`);
          const next = {
            ...entry.row,
            ...rows.get(entry.id),
            ...entry.set,
            ...(touchedAt !== undefined ? { updatedAt: touchedAt } : {}),
          };
          rows.set(entry.id, next);
          published.set(entry.target.name, rows);
          writtenRows.set(rowKey(entry.target.name, entry.id), {
            table: entry.target.table,
            row: next,
            owners: new Set(
              updateOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            ),
          });
        }
        for (const entry of combined.updates) {
          touch(
            entry.target,
            published.get(entry.target.name)!.get(entry.id)!,
            updateOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            { ...entry.row, ...entry.seen },
          );
        }
        await auditApply(
          tx,
          combined,
          plans.flatMap(({ match }) => (match?.receipt ? [match.receipt] : [])),
        );
        const removals = new Map(
          combined.removals.map((entry) => [
            `${entry.target.name}:${entry.id}`,
            entry,
          ]),
        );
        for (const group of orderedInserts(
          combined.removals.map((entry) => ({
            target: entry.target,
            id: entry.id,
            naturalKey: entry.id,
            values: entry.row ?? { id: entry.id },
          })),
        ).reverse()) {
          await removeRecords(
            tx,
            group[0]!.target,
            group.map((entry) => entry.id),
          );
          for (const entry of group) {
            const owners =
              removalOwners.get(`${entry.target.name}:${entry.id}`) ?? [];
            writtenRows.set(rowKey(entry.target.name, entry.id), {
              table: entry.target.table,
              row: null,
              owners: new Set(owners),
            });
            touch(
              entry.target,
              removals.get(`${entry.target.name}:${entry.id}`)?.row ?? {
                id: entry.id,
              },
              owners,
            );
          }
        }
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const entry of plan.diff.removals) {
            noteChanged(ownerKey(recordEntity(entry.target), entry.id), [
              owner,
            ]);
            noteChanged(scopeOwnerKey(plan.computed.scope), [owner]);
          }
          for (const entry of plan.diff.rejections)
            noteChanged(ownerKey(recordEntity(entry.target), entry.id), [
              owner,
            ]);
        }
        if (combined.removals.length)
          await q.execute(sql`
      DELETE FROM "RecordKey" k USING jsonb_to_recordset(${JSON.stringify(plans.flatMap((plan) => plan.diff.removals.map((entry) => ({ kind: plan.computed.scope.kind, key: plan.computed.scope.key, entity: recordEntity(entry.target), id: entry.id }))))}::jsonb) AS r(kind text, key text, entity text, id uuid)
      WHERE k."scopeKind" = r.kind AND k."scopeKey" = r.key AND k.entity = r.entity AND k."entityId" = r.id`);
        if (combined.rejections.length) {
          const rejected = await q.execute<{ kind: string; key: string }>(sql`
      UPDATE "RecordKey" k SET "rejectedAt" = coalesce(k."rejectedAt", now())
      FROM jsonb_to_recordset(${JSON.stringify(combined.rejections.map((entry) => ({ entity: recordEntity(entry.target), id: entry.id })))}::jsonb) AS r(entity text, id uuid)
      WHERE k.entity = r.entity AND k."entityId" = r.id
      RETURNING k."scopeKind" AS kind, k."scopeKey" AS key`);
          const rejectionPlanOwners = plans
            .filter((plan) => plan.diff.rejections.length > 0)
            .map((plan) => scopeId(plan.computed.scope));
          for (const owner of rejected.rows)
            noteChanged(scopeOwnerKey(owner), rejectionPlanOwners);
        }
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const merge of plan.diff.merges) {
            const verdict = await mergeRecords(tx, registry, {
              target: merge.target,
              a: merge.survivorId,
              b: merge.absorbedId,
              keepId: merge.keepId,
              basis: merge.basis,
            });
            if (verdict.merged) {
              for (const key of verdict.keys) noteChanged(key, [owner]);
              discovered.push(...verdict.scopes);
              if (merge.target.entity) entities.add(merge.target.entity);
            } else if (!keepsBaseline(options.intent)) {
              // An approval applies the reviewed merge or nothing.
              throw new KernelRefusal(
                `${plan.computed.scope.kind} ${plan.computed.scope.key}: merge refused (${verdict.reason === "decided" ? `decided: ${verdict.channels.join(", ")}` : verdict.reason})`,
              );
            } else
              switch (verdict.reason) {
                case "unknown-record":
                  plan.gaps.push({
                    kind: "evidence",
                    input: "both records to exist before they can merge",
                    actor: "agent",
                    workClass: "evidence_wait",
                    holdKind: null,
                    cause: "kernel.merge-refused",
                    roster: "stable",
                    since: null,
                    until: null,
                    inputHash: null,
                    actions: [],
                  });
                  break;
                case "not-minted":
                case "decided": {
                  const [first, second] = [
                    recordSubject(recordEntity(merge.target), merge.survivorId),
                    recordSubject(recordEntity(merge.target), merge.absorbedId),
                  ].sort();
                  const actions: KernelGapAction[] = [
                    {
                      channel: "identity",
                      kind: "same",
                      subject: first!,
                      field: second!,
                      label: "Same record",
                    },
                    {
                      channel: "identity",
                      kind: "distinct",
                      subject: first!,
                      field: second!,
                      label: "Different records",
                    },
                  ];
                  plan.gaps.push({
                    kind: "decision",
                    input: "whether these two records are the same",
                    ...gapClass(plan.computed.scope, {
                      kind: "decision",
                      actor: "you",
                      actions,
                    }),
                    cause: "kernel.merge-refused",
                    roster: "stable",
                    since: null,
                    until: null,
                    inputHash: null,
                    actions,
                  });
                  break;
                }
                default: {
                  const unreachable: never = verdict;
                  throw new Error(
                    `Unhandled merge verdict: ${String(unreachable)}`,
                  );
                }
              }
          }
        }
        if (combined.bindingsRemove.length)
          await q.execute(sql`
      DELETE FROM "EvidenceBinding" b USING jsonb_to_recordset(${JSON.stringify(combined.bindingsRemove.map((entry) => ({ kind: entry.fact.kind, id: entry.fact.id, basis: entry.basis })))}::jsonb) AS r(kind text, id text, basis text)
      WHERE b."factKind" = r.kind AND b."factId" = r.id AND b.basis = r.basis`);
        await insertRows(
          q,
          evidenceBinding,
          plans.flatMap((plan) =>
            plan.diff.bindingsAdd.map((entry) => ({
              factKind: entry.fact.kind,
              factId: entry.fact.id,
              basis: entry.basis,
              eventKey: entry.eventKey,
              scopeKind: plan.computed.scope.kind,
              scopeKey: plan.computed.scope.key,
            })),
          ),
          sql`
      ON CONFLICT ("factKind", "factId", basis) DO UPDATE SET "eventKey" = excluded."eventKey", "scopeKind" = excluded."scopeKind", "scopeKey" = excluded."scopeKey"`,
        );
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const binding of [
            ...plan.diff.bindingsAdd,
            ...plan.diff.bindingsRemove,
          ]) {
            noteChanged(bindingEventKey(binding.eventKey), [owner]);
            noteChanged(bindingFactKey(binding.fact), [owner]);
            noteChanged(bindingScopeKey(plan.computed.scope), [owner]);
          }
        }
      }),
    provenance,
    plans.map((plan) => plan.computed.scope),
  );

  if (footprint.size) await charge?.([], [...footprint], tx);

  const membershipsAfter = await relatedMemberships(
    tx,
    registry,
    plans.flatMap((plan) => changesOf(plan.diff)),
  );
  const lockedMembershipKeys = new Set(
    membershipKeys(membershipsBefore, false),
  );
  const previousChangedMemberships = new Map(
    [...membershipsBefore].map(([index, rows]) => {
      const affected = new Set(
        (membershipsAfter.get(index) ?? []).map((row) => row.id),
      );
      return [index, rows.filter((row) => affected.has(row.id))] as const;
    }),
  );
  const relatedKeys = [
    ...membershipKeys(previousChangedMemberships, true),
    ...membershipKeys(membershipsAfter, true),
  ];
  if (relatedKeys.some((key) => !lockedMembershipKeys.has(key)))
    throw new KernelConflict(
      "Joined predicate membership moved after its fence",
    );
  const relatedOwners = plans
    .filter((plan) => changesOf(plan.diff).length > 0)
    .map((plan) => scopeId(plan.computed.scope));
  for (const key of relatedKeys) noteChanged(key, relatedOwners);
  for (const check of checks) await check();
  for (const plan of plans) await plan.match?.verify();
  for (const plan of plans) {
    const { reconciler, scope } = plan.computed;
    if (reconciler.publishGaps)
      plan.gaps = await reconciler.publishGaps(tx, scope, plan.gaps);
    const { kind, key } = scope;
    if (
      kind !== "bankEvent" ||
      !key.startsWith("work:payment-notice:") ||
      plan.heldBaseline ||
      plan.gaps.length
    )
      continue;
    const conflict = await publishBankPaymentNotice(tx, key);
    if (conflict)
      plan.gaps.push({
        kind: "decision",
        actor: "agent",
        workClass: "agent_work",
        holdKind: null,
        cause: "bankEvent.notice.payment-conflict",
        roster: "stable",
        input: conflict,
        cohort: paymentNoticeCohort,
        inputHash: null,
        since: null,
        until: null,
        actions: [],
        relatedSubjects: [`email:${key.slice("work:payment-notice:".length)}`],
      });
  }
  await withDatabaseOperationPhase("dependencies", async () => {
    await fileBatchAsks(q, plans);
    const asks = await batchAsks(q, plans);
    const downstream = await markDirty(q, registry, {
      keys: [...changed],
      discovers: discovered,
      excludes: plans.map((plan) => plan.computed.scope),
      reason: `output:${plans[0]!.computed.scope.kind}`,
    });
    const metadata = batchScopeMetadata(plans);
    // A binding a sibling in the same batch rewrote re-dirties this plan so
    // batching stays equivalent to serial execution.
    const staleSiblings = batchChanges.staleSiblings(metadata);
    const states = plans.map((plan) => {
      const { computed, claim } = plan;
      const id = scopeId(computed.scope);
      const pending = asks.get(id) ?? [];
      const optionalAsks = new Set(
        computed.missing
          .filter((entry) => entry.optional)
          .map((entry) => entry.inputHash),
      );
      // A settled ask (given up, or rejected for its content) is no gap:
      // the record shows it with its reason, and nothing waits on it.
      const current = fenced.current.get(id);
      const priorGaps = new Map(
        current?.gaps.map((gap) => [gapContent(gap), gap]),
      );
      const gaps = plan.gaps
        .flatMap((gap) => {
          if (plan.heldBaseline && gap.askState !== undefined) return [gap];
          const ask = gap.inputHash
            ? pending.find((entry) => entry.inputHash === gap.inputHash)
            : undefined;
          if (!ask) return [gap];
          if (askSettled(ask)) return [];
          if (ask.cancelled && optionalAsks.has(ask.inputHash)) return [];
          const member = askBlockedGap(ask, gap.input, gap.since);
          return [member ?? { ...gap, askState: askGapState(ask) }];
        })
        .map((gap) => {
          if (isDriftGap(gap)) return gap;
          const previous = priorGaps.get(gapContent(gap));
          const since =
            previous?.since ??
            gap.since ??
            (previous ? current?.gapSince : null) ??
            claim.dirtiedAt.toISOString();
          return { ...gap, since };
        });
      const ownPrints = new Map<Key, Fingerprint>();
      for (const key of computed.keys.keys()) {
        const written = writtenRows.get(key);
        if (written?.owners.has(id))
          ownPrints.set(
            key,
            projectedRowFingerprint(
              computed.reconciler,
              written.table,
              written.row,
            ),
          );
      }
      return {
        scopeKind: computed.scope.kind,
        scopeKey: computed.scope.key,
        version: computed.reconciler.version,
        rules: computed.reconciler.rules,
        gaps,
        inputs: usedInputs(computed),
        reconciliationBasis: plan.heldBaseline
          ? (fenced.current.get(id)?.basis ?? null)
          : hasAcceptedRecord(plan) || fenced.current.get(id)?.basis?.facts
            ? acceptanceBasis(computed, ownPrints)
            : null,
        stage: resolveStage({
          ended: false,
          stuck: pending.some(askIsStuck),
          working: false,
          gaps,
        }),
        nextActor: nextActor(gaps),
        firstGap: gaps[0]?.input ?? null,
        inputsHash: computed.inputsHash,
        durationMs: Math.round(computed.durationMs),
        errorClass: null,
        error: null,
        reconciledAt: new Date(),
        inputsChangedAt: claim.dirtiedAt,
      };
    });
    // A requested follow-up is a new turn even if its scope is on a later page.
    await captureSiblings?.();
    const siblingInvalidations = staleSiblings.length
      ? [
          await markDirty(q, registry, {
            keys: [],
            discovers: staleSiblings,
            reason: `output:${plans[0]!.computed.scope.kind}`,
          }),
        ]
      : [];
    const queued = await queueChangedFollowups(q, registry, plans);
    const dirtied = [downstream, ...siblingInvalidations, ...queued].filter(
      (entry) => entry && entry.count,
    );
    if (dirtied.length)
      await wakeAfterCommit(tx, {
        routine: dirtied.every((entry) => entry?.routine),
      });
    const deadlines = states.map(({ gaps }) =>
      gaps.reduce<string | null>(
        (first, gap) =>
          gap.kind === "time" && gap.until && (!first || gap.until < first)
            ? gap.until
            : first,
        null,
      ),
    );
    const firstDeadline = deadlines.filter((at) => at !== null).sort()[0];
    if (firstDeadline)
      await wakeAtDeadline(tx, new Date(firstDeadline), "kernel.time-gap");
    for (let start = 0; start < metadata.length; start += STATE_PAGE) {
      const end = Math.min(start + STATE_PAGE, metadata.length);
      const page = metadata.slice(start, end);
      const stateWrite = insertRowsStatement(
        scopeState,
        states.slice(start, end),
        sql`ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
        version = excluded.version, rules = excluded.rules, gaps = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN '[]'::jsonb ELSE excluded.gaps END, inputs = excluded.inputs, stage = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN ${kernelStage.enum.ended} ELSE excluded.stage END,
        "reconciliationBasis" = excluded."reconciliationBasis",
        "nextActor" = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN NULL ELSE excluded."nextActor" END, "firstGap" = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN NULL ELSE excluded."firstGap" END, "inputsHash" = excluded."inputsHash", "durationMs" = excluded."durationMs",
        "errorClass" = NULL, error = NULL, "reconciledAt" = excluded."reconciledAt", "inputsChangedAt" = excluded."inputsChangedAt"`,
      );
      if (!stateWrite)
        throw new KernelContractError("An applied batch needs scope state");
      // Follow-ups have already raised seq.
      await q.execute(sql`
        WITH wanted AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(page.map(({ keys: _keys, ...scope }, i) => ({ ...scope, deadline: deadlines[start + i] })))}::jsonb)
            AS w(kind text, key text, seq bigint, token uuid, "clearDrift" boolean, deadline timestamptz)
        ), written_state AS (
          ${stateWrite} RETURNING 1
        ), cleared_drift AS (
          DELETE FROM "Drift" d USING wanted
          WHERE wanted."clearDrift" AND d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key
          RETURNING 1
        ), done AS (
          DELETE FROM "ScopeDirty" d USING wanted
          WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d.seq = wanted.seq AND d."claimToken" = wanted.token
            AND wanted.deadline IS NULL
          RETURNING d."scopeKind", d."scopeKey"
        ), released AS (
          -- A publication ends the scope's run of conflicts.
          UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = 0, "lastError" = NULL,
            "availableAt" = CASE WHEN d.seq = wanted.seq THEN wanted.deadline ELSE d."availableAt" END,
            reason = CASE WHEN d.seq = wanted.seq THEN 'time-gap' ELSE d.reason END,
            "memberDecided" = d."memberDecided" AND d.seq <> wanted.seq,
            attempts = 0
          FROM wanted
          WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token
            AND (d.seq <> wanted.seq OR wanted.deadline IS NOT NULL)
          RETURNING 1
        ) SELECT count(*) AS states FROM written_state`);
    }
    const workItemScopes = [
      ...plans.map((plan) => plan.computed.scope),
      ...drifts.map((entry) => entry.computed.scope),
      ...recordKeys
        .filter((row) => row.entity === "purchase")
        .map((row) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${row.entityId}`,
        })),
      ...combined.removals
        .filter((entry) => recordEntity(entry.target) === "purchase")
        .map((entry) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${entry.id}`,
        })),
      ...combined.rejections
        .filter((entry) => recordEntity(entry.target) === "purchase")
        .map((entry) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${entry.id}`,
        })),
      ...[...combined.bindingsAdd, ...combined.bindingsRemove]
        .filter(
          (binding) =>
            binding.fact.kind === "orderObservation" &&
            Boolean(binding.eventKey),
        )
        .map((binding) => ({
          kind: "purchaseEvent",
          key: binding.eventKey,
        })),
    ];
    await syncWorkItemsForScopes(
      q,
      workItemScopes,
      workItemConsumers(registry),
    );
    if (entities.size)
      await recordChange(tx, { kind: "source", categories: [...entities] });
  });
  return [
    ...outcomes,
    ...plans.map((plan) => {
      const disagreements = plan.computed.desired?.disagreements ?? [];
      return {
        ...outcome(
          plan.computed.scope,
          plan.gaps.length ? "waiting" : "applied",
          plan.gaps,
        ),
        ...(disagreements.length && { disagreements }),
      };
    }),
  ];
}

/** A locked fallback uses the same set-based writer with one scope. */
export async function applyOne(
  tx: Database,
  registry: KernelRegistry,
  computed: Computed,
  claimed: ClaimedScope,
  options: ApplyOptions,
  proposals: Proposals,
): Promise<Outcome> {
  return (
    await applyBatch(
      tx,
      registry,
      [{ computed, claim: claimed }],
      options,
      proposals,
    )
  )[0]!;
}
