import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  HELD_BASELINE_INPUT,
  kernelStage,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import {
  runPurpose,
  runTrigger,
  type SweepFamily,
} from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import {
  orderedTextArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { scopeState } from "~/server/db/kernel-schema";
import {
  repositoryParentDatabase,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { decodeRows, int8 } from "~/server/kernel/sql-scalars";
import { isoText } from "~/server/kernel/sql-time";
import {
  syncWorkItemsForScopes,
  workItemConsumers,
  type WorkItemConsumer,
} from "~/server/kernel/work-item-projection";

import {
  differenceFor,
  emptyDifference,
  outcome,
  type ApplyOptions,
  type ApplyQuery,
  type PendingPublication,
  type Plan,
  type Proposals,
} from "./apply-writes";
import type { AskCondition } from "./ask-gap";
import {
  ClaimLapsedError,
  isDeterministicPgError,
  LOCKED_RUN_AFTER_CONFLICTS,
  MAX_SCOPE_ATTEMPTS,
  rawError,
  settleFailure,
  settleTransientScopes,
  type ClaimedScope,
} from "./claim";
import { computeBatch, type Computed } from "./compute";
import { noteKernelRoundActivity } from "./context";
import type { ColumnValues, Outcome, Reconciler, ScopeRef } from "./define";
import { isEmptyDifference, type Difference } from "./diff";
import { markDirty } from "./dirty";
import {
  currentDriftPlan,
  driftGaps,
  keptRecorded,
  proposalOf,
} from "./drift-proposals";
import {
  driftPlan,
  driftRuling,
  fillsEmpty,
  needsAttachmentApproval,
  newAttachments,
  noChangeDrift,
  protectsHistory,
  type DriftPlan,
} from "./drift-ruling";
import {
  HouseholdWriteBusyError,
  requireGate,
  type GateLane,
  type WriteMode,
} from "./gate";
import { DRIFT_GAP_INPUTS, isDriftGap } from "./held-gap";
import { canonicalJson, scopeId } from "./keys";
import {
  approvedPlan,
  isMemberSweep,
  keepsBaseline,
} from "./publication-intent";
import type { KernelRegistry } from "./registry";
import { acceptanceBasis, hasAcceptedOutput } from "./scope-history";
import { ASK } from "./vocab";

/** An explicit standing input can authorize only the field that cites it. */
function standingAuthority(computed: Computed, ref: string): boolean {
  return (
    computed.localKeys.has(ref) &&
    computed.reconciler.reads.some(
      (source) =>
        source.type === "table" &&
        source.indexes?.some(
          (index) => index.standing && ref.startsWith(`index:${index.name}:`),
        ),
    )
  );
}

/** A new record whose supplied values all carry current field authority. */
function citesDecisions(
  computed: Computed,
  insert: Difference["inserts"][number],
): boolean {
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const record = computed.desired!.records.find(
    (record) =>
      record.target.name === insert.target.name &&
      record.naturalKey === insert.naturalKey,
  );
  return (
    !!record &&
    Object.keys(record.values).every((field) => {
      const ref = record.provenance[field] ?? "";
      return decisionIds.has(ref) || standingAuthority(computed, ref);
    })
  );
}

function holdsBaseline(
  computed: Computed,
  proposed: Difference,
  options: ApplyOptions,
  drifted: ReadonlySet<string>,
): boolean {
  const desired = computed.desired!;
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const fieldAuthorized = (ref: string) =>
    decisionIds.has(ref) || standingAuthority(computed, ref);
  return (
    desired.disagreements.length > 0 ||
    // A stored proposal holds the scope, baseline or not, while anything it
    // could propose remains: records, bindings, ownership or non-fill asks.
    (keepsBaseline(options.intent) &&
      drifted.has(scopeId(computed.scope)) &&
      (!isEmptyDifference(proposed) ||
        newAttachments(computed).length > 0 ||
        computed.missing.some((missing) => !missing.fill))) ||
    (keepsBaseline(options.intent) &&
      protectsHistory(computed) &&
      (proposed.inserts.some(
        (insert) =>
          !insert.target.projection && !citesDecisions(computed, insert),
      ) ||
        proposed.removals.some(
          (removal) => !decisionIds.has(removal.decision ?? ""),
        ) ||
        proposed.merges.length > 0 ||
        proposed.rejections.length > 0 ||
        needsAttachmentApproval(computed) ||
        computed.missing.some((missing) => !missing.fill) ||
        proposed.updates.some((update) =>
          Object.keys(update.set).some((field) => {
            // An empty value a fillable column gains is a fill, not a rewrite.
            if (fillsEmpty(computed, update, field)) return false;
            const desiredRecord = desired.records.find(
              (record) =>
                record.target.name === update.target.name &&
                record.naturalKey === update.naturalKey,
            );
            const patch = desired.patches.find(
              (patch) =>
                patch.target.name === update.target.name &&
                patch.id === update.id &&
                Object.hasOwn(patch.values, field),
            );
            return (
              !update.target.projection &&
              !fieldAuthorized(
                desiredRecord?.provenance[field] ??
                  patch?.provenance[field] ??
                  "",
              )
            );
          }),
        ) ||
        proposed.bindingsRemove.some(
          (binding) =>
            binding.basis !== "baseline" &&
            !(
              binding.basis === "decision" &&
              proposed.bindingsAdd.some(
                (added) =>
                  added.basis === "decision" &&
                  added.fact.kind === binding.fact.kind &&
                  added.fact.id === binding.fact.id,
              )
            ),
        ) ||
        proposed.bindingsAdd.some(
          (binding) =>
            binding.basis !== "decision" &&
            !computed.storedBindings.some(
              (stored) =>
                stored.basis === "baseline" &&
                stored.fact.kind === binding.fact.kind &&
                stored.fact.id === binding.fact.id &&
                stored.eventKey === binding.eventKey,
            ),
        )))
  );
}

/**
 * A held scope still applies what current Decisions supply: field updates
 * citing them, new records whose values all cite them, removals they require,
 * and decision-basis bindings with the decision binding each replaces.
 */
function decisionUpdates(computed: Computed, proposed: Difference): Difference {
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const sources = [...computed.desired!.records, ...computed.desired!.patches];
  const byRecord = new Map<string, typeof sources>();
  for (const source of sources) {
    const key = `${source.target.name}\0${source.id}`;
    byRecord.set(key, [...(byRecord.get(key) ?? []), source]);
  }
  const result = emptyDifference();
  for (const update of proposed.updates) {
    const records = byRecord.get(`${update.target.name}\0${update.id}`) ?? [];
    // A patch has the same authority contract as a record: the current
    // Decision must cite this exact proposed field value, not another write.
    const fields = Object.keys(update.set).filter((field) =>
      records.some(
        (record) =>
          Object.hasOwn(record.values, field) &&
          canonicalJson(record.values[field]) ===
            canonicalJson(update.set[field]) &&
          (decisionIds.has(record.provenance[field] ?? "") ||
            standingAuthority(computed, record.provenance[field] ?? "")),
      ),
    );
    if (!fields.length) continue;
    const set = Object.fromEntries(
      fields.map((field) => [field, update.set[field]]),
    );
    result.updates.push({
      ...update,
      set,
      seen: Object.fromEntries(
        fields.map((field) => [field, update.seen[field]]),
      ),
      row: { ...update.row, ...update.seen, ...set },
    });
  }
  // A carried record never references a new record that stays held.
  let inserts = proposed.inserts.filter((insert) =>
    citesDecisions(computed, insert),
  );
  for (let size = -1; size !== inserts.length;) {
    size = inserts.length;
    const held = new Set(
      proposed.inserts
        .filter((insert) => !inserts.includes(insert))
        .map((insert) => insert.id),
    );
    inserts = inserts.filter(
      (insert) =>
        !Object.values(insert.values).some(
          (value) => typeof value === "string" && held.has(value),
        ),
    );
  }
  result.inserts = inserts;
  result.removals = proposed.removals.filter((removal) =>
    decisionIds.has(removal.decision ?? ""),
  );
  const fact = (entry: { fact: { kind: string; id: string } }) =>
    `${entry.fact.kind}:${entry.fact.id}`;
  result.bindingsAdd = proposed.bindingsAdd.filter(
    (binding) => binding.basis === "decision",
  );
  const replaced = new Set(result.bindingsAdd.map(fact));
  result.bindingsRemove = proposed.bindingsRemove.filter(
    (binding) => binding.basis === "decision" && replaced.has(fact(binding)),
  );
  return result;
}

/** What remains of a proposed difference once a held scope applies its decision changes. */
function withoutApplied(proposed: Difference, applied: Difference): Difference {
  const binding = (entry: Difference["bindingsRemove"][number]) =>
    `${entry.fact.kind}:${entry.fact.id}:${entry.basis}:${entry.eventKey}`;
  const added = new Set(applied.bindingsAdd.map(binding));
  const unbound = new Set(applied.bindingsRemove.map(binding));
  const inserted = new Set(
    applied.inserts.map((entry) => `${entry.target.name}:${entry.naturalKey}`),
  );
  const removed = new Set(
    applied.removals.map((entry) => `${entry.target.name}:${entry.id}`),
  );
  return {
    ...proposed,
    inserts: proposed.inserts.filter(
      (entry) => !inserted.has(`${entry.target.name}:${entry.naturalKey}`),
    ),
    updates: proposed.updates.flatMap((entry) => {
      const done = applied.updates.find(
        (update) =>
          update.target.name === entry.target.name && update.id === entry.id,
      );
      const columns = Object.keys(entry.set).filter(
        (column) =>
          !done ||
          !Object.hasOwn(done.set, column) ||
          canonicalJson(done.set[column]) !== canonicalJson(entry.set[column]),
      );
      if (!columns.length) return [];
      const pick = (values: ColumnValues) =>
        Object.fromEntries(columns.map((column) => [column, values[column]]));
      return [{ ...entry, set: pick(entry.set), seen: pick(entry.seen) }];
    }),
    bindingsAdd: proposed.bindingsAdd.filter(
      (entry) => !added.has(binding(entry)),
    ),
    removals: proposed.removals.filter(
      (entry) => !removed.has(`${entry.target.name}:${entry.id}`),
    ),
    bindingsRemove: proposed.bindingsRemove.filter(
      (entry) => !unbound.has(binding(entry)),
    ),
  };
}

// The held publication applies Decision-authorized writes first. The proposal
// covers the selected computation's remaining effects after those writes.
function heldDrift(
  visible: Computed,
  hidden: Computed | undefined,
  proposed: Difference,
  applied: Difference,
): DriftPlan {
  const selected = hidden?.desired
    ? driftPlan(visible, hidden)
    : {
        computed: visible,
        diff: proposed,
        releaseBaseline: false,
        ruling: visible.desired?.disagreements.length
          ? ("disagreement" as const)
          : ("hold" as const),
      };
  const diff = withoutApplied(selected.diff, applied);
  return {
    ...selected,
    diff,
    ruling: selected.releaseBaseline
      ? driftRuling(selected.computed, diff)
      : selected.ruling,
  };
}

export function hasAcceptedRecord({ computed, diff }: Plan) {
  return (
    computed.storedBindings.length > 0 ||
    diff.bindingsAdd.length > 0 ||
    computed.owned.some((record) => !record.target.projection) ||
    [...diff.inserts, ...diff.updates].some((entry) => !entry.target.projection)
  );
}

/**
 * Compare the decision a member can make, including its exact actions and
 * cause revision; a cause revision bump restarts the gap. The cause code and
 * roster name its producer, not the decision. A candidates gap is its roster,
 * whatever its wording.
 */
export function gapContent({
  since: _since,
  askState: _askState,
  cause: _cause,
  roster,
  ...gap
}: KernelGap) {
  return canonicalJson(roster === "candidates" ? { ...gap, input: null } : gap);
}

/** Scalars decode here; stored gap and basis JSON pass through unwalked. */
const claimedRow = z.object({
  kind: z.string(),
  key: z.string(),
  seq: int8,
  live: z.boolean(),
  attempts: z.number().int(),
  drifted: z.boolean(),
  basis: z.custom<typeof scopeState.$inferSelect.reconciliationBasis>(
    () => true,
  ),
  gaps: z.custom<KernelGap[]>(() => true),
  gapSince: z.string().nullable(),
  links: z.array(z.string()),
});

export async function claimedRows(
  q: ApplyQuery,
  claimed: readonly ClaimedScope[],
  lock: boolean,
) {
  const result = await q.execute(sql`
    SELECT d."scopeKind" AS kind, d."scopeKey" AS key, d.seq, d.attempts,
      (d."claimToken" = wanted.token::uuid AND d."claimDeadline" > now()) AS live,
      EXISTS (
        SELECT 1 FROM "Drift" p
        WHERE p."scopeKind" = d."scopeKind" AND p."scopeKey" = d."scopeKey"
          AND jsonb_array_length(coalesce(p.difference->'disagreements', '[]'::jsonb)) = 0
      ) AS drifted,
      s."reconciliationBasis" AS basis,
      coalesce(s.gaps, '[]'::jsonb) AS gaps,
      ${isoText(sql`coalesce(s."inputsChangedAt", s."reconciledAt")`)} AS "gapSince",
      ARRAY(SELECT a."inputHash" FROM "AskScope" l JOIN "Ask" a ON a.id = l."askId"
        WHERE (l."scopeKind", l."scopeKey") = (d."scopeKind", d."scopeKey")) AS links
    FROM "ScopeDirty" d JOIN unnest(
      ${orderedTextArrayParam(claimed.map((item) => item.kind))},
      ${orderedTextArrayParam(claimed.map((item) => item.key))},
      ${orderedTextArrayParam(claimed.map((item) => item.token))}
    ) AS wanted(kind, key, token) ON d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key
    LEFT JOIN "ScopeState" s ON s."scopeKind" = d."scopeKind" AND s."scopeKey" = d."scopeKey"
    ORDER BY d."scopeKind", d."scopeKey" ${lock ? sql`FOR UPDATE OF d` : sql``}`);
  return new Map(
    decodeRows(result, claimedRow).map((row) => [scopeId(row), row]),
  );
}

/** Capture the changes attributable to one page while no other writer can raise its fences. */
export async function siblingFences(
  q: ApplyQuery,
  siblings: readonly PendingPublication[],
  lane?: GateLane,
) {
  await requireGate(q, lane);
  return claimedRows(
    q,
    siblings.map(({ claim }) => claim),
    false,
  );
}

export type SiblingFences = Awaited<ReturnType<typeof siblingFences>>;

export function advanceSiblingFences(
  siblings: readonly PendingPublication[],
  before: SiblingFences,
  after: SiblingFences,
) {
  for (const sibling of siblings) {
    const id = scopeId(sibling.claim);
    const previous = before.get(id);
    const next = after.get(id);
    const fenceSeq = sibling.fenceSeq ?? sibling.claim.seq;
    if (
      previous?.live &&
      next?.live &&
      previous.seq === fenceSeq &&
      next.seq !== fenceSeq
    ) {
      sibling.fenceSeq = next.seq;
      // Settle with the load's seq so a scope dirtied by a sibling runs again.
      sibling.claim = { ...sibling.claim, attempts: next.attempts };
    }
  }
}

/**
 * Lock every scope's `ScopeDirty` row behind the gate the transaction
 * admitted on entry and compare it with the `seq` its load claimed. Every
 * input mutation raises the `seq` of each scope its keys reach, so an
 * unchanged `seq` under the row lock proves the load current; a mutation
 * still in flight waits on the lock and dirties the scope again afterwards.
 */
export async function fenceBatch(
  q: ApplyQuery,
  page: readonly PendingPublication[],
) {
  await requireGate(q);
  const current = await claimedRows(
    q,
    page.map(({ claim }) => claim),
    true,
  );
  const active: { computed: Computed; claim: ClaimedScope }[] = [];
  // Scopes with a stored Drift proposal, which only its approval publishes.
  const drifted = new Set<string>();
  const conflicted: ClaimedScope[] = [];
  const outcomes: Outcome[] = [];
  for (const { computed: item, claim, fenceSeq } of page) {
    const row = current.get(scopeId(item.scope));
    if (!row?.live) {
      outcomes.push(outcome(item.scope, "failed", [], new ClaimLapsedError()));
      continue;
    }
    if (row.seq !== (fenceSeq ?? claim.seq)) {
      conflicted.push(claim);
      outcomes.push(outcome(item.scope, "conflict"));
      continue;
    }
    active.push({ computed: item, claim });
    if (row.drifted) drifted.add(scopeId(item.scope));
  }
  if (conflicted.length) await releaseClaims(q, conflicted, "conflict");
  return { active, outcomes, drifted, current };
}

const CONFLICT_COUNT = {
  conflict: sql`d.conflicts + 1`,
  busy: sql`d.conflicts`,
  unlock: sql`least(d.conflicts, ${LOCKED_RUN_AFTER_CONFLICTS - 1})`,
} as const;

/**
 * One retry mutation for a batch; a release spends no attempt. `conflict`
 * counts a lost race against these scopes. `busy` keeps the count. `unlock`
 * returns a locked scope that never reached the gate to one conflict short of
 * the locked path.
 */
const RELEASE_DEADLOCK_RETRIES = 3;

export async function releaseClaims(
  q: ApplyQuery,
  claims: readonly ClaimedScope[],
  count: keyof typeof CONFLICT_COUNT,
  delayMs = 0,
) {
  if (!claims.length) return;
  const statement = sql`
    WITH held AS MATERIALIZED (
      SELECT d."scopeKind", d."scopeKey" FROM "ScopeDirty" d
      JOIN unnest(${orderedTextArrayParam(claims.map((item) => item.kind))}, ${orderedTextArrayParam(claims.map((item) => item.key))}, ${orderedTextArrayParam(claims.map((item) => item.token))}) AS wanted(kind, key, token)
        ON d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token::uuid
      ORDER BY d."scopeKind", d."scopeKey" FOR UPDATE OF d
    )
    UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = ${CONFLICT_COUNT[count]}
      ${delayMs > 0 ? sql`, "availableAt" = greatest(d."availableAt", now() + make_interval(secs => ${delayMs / 1000}))` : sql``}
    FROM held WHERE d."scopeKind" = held."scopeKind" AND d."scopeKey" = held."scopeKey"`;
  // Rows are locked in the order every dirtying writer locks them (kind, then
  // key). When called on the root pool outside an enclosing transaction, retry
  // transient 40P01 deadlocks against concurrent applyBatch markDirty writes.
  const canRetry = !("rollback" in q);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await q.execute(statement);
      return;
    } catch (error) {
      if (
        !canRetry ||
        attempt >= RELEASE_DEADLOCK_RETRIES ||
        findPgError(error)?.code !== "40P01"
      )
        throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 25 * 2 ** attempt + Math.floor(Math.random() * 25)),
      );
    }
  }
}

/** Queue the union of missing envelopes and replace all scope links together. */
export async function fileBatchAsks(q: ApplyQuery, plans: readonly Plan[]) {
  const active = plans.filter((plan) => !plan.heldBaseline);
  if (!active.length) return;
  const wanted = active.flatMap(({ computed }) =>
    computed.missing.map((missing) => ({
      scopeKind: computed.scope.kind,
      scopeKey: computed.scope.key,
      inputHash: missing.inputHash,
      feature: missing.kind.feature,
      producer: missing.kind.producer,
      promptVersion: missing.kind.promptVersion,
      input: missing.envelope,
      maxAttempts: missing.kind.maxAttempts,
      optional: missing.optional,
    })),
  );
  if (wanted.length) {
    await q.execute(sql`
    WITH wanted AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) AS w(
        "scopeKind" text, "scopeKey" text, "inputHash" text, feature text, producer text, "promptVersion" text, input jsonb, "maxAttempts" int)
    ), inserted AS (
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, "maxAttempts")
      SELECT DISTINCT ON ("inputHash") "inputHash", feature, producer, "promptVersion", input, "maxAttempts" FROM wanted
      ON CONFLICT ("inputHash") DO NOTHING RETURNING id, "inputHash"
    )
    INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
    SELECT coalesce(inserted.id, existing.id), wanted."scopeKind", wanted."scopeKey" FROM wanted
    LEFT JOIN inserted USING ("inputHash") LEFT JOIN "Ask" existing USING ("inputHash")
    ON CONFLICT DO NOTHING`);
    noteKernelRoundActivity("asks");
  }
  // An Ask given up before anything was sent (a refusal before sending spends
  // no attempt) charged nothing and decided nothing; a scope that still needs
  // it re-queues it for its next eligible window rather than leaving it given up.
  const required = wanted.filter((row) => !row.optional);
  if (required.length)
    await q.execute(sql`
    UPDATE "Ask" SET "cancelledAt" = NULL, "lastError" = NULL,
      "availableAt" = least("availableAt", now()), "wakeVersion" = "wakeVersion" + 1
    WHERE "inputHash" = ANY(${textArrayParam([...new Set(required.map((row) => row.inputHash))])})
      AND "cancelledAt" IS NOT NULL AND state = ${ASK.queued} AND attempts = 0
      AND "claimToken" IS NULL`);
  // An Ask whose last link this removes is a Stranded Ask: no runner claims
  // it and no waiter reads it. Delete it while nothing started it; cancelling
  // would read as a member's abandonment once it is filed again. Any link,
  // a cancelled Run's included, keeps it for that Run's retry.
  const retained = active.flatMap(({ computed }) =>
    [...computed.missing, ...computed.answers].map(({ inputHash }) => ({
      scopeKind: computed.scope.kind,
      scopeKey: computed.scope.key,
      inputHash,
    })),
  );
  await q.execute(sql`
    WITH unlinked AS (
      DELETE FROM "AskScope" links USING unnest(${orderedTextArrayParam(active.map((plan) => plan.computed.scope.kind))}, ${orderedTextArrayParam(active.map((plan) => plan.computed.scope.key))}) AS scopes(kind, key)
      WHERE links."scopeKind" = scopes.kind AND links."scopeKey" = scopes.key
        AND links."runId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "Ask" a JOIN jsonb_to_recordset(${JSON.stringify(retained)}::jsonb) AS w("scopeKind" text, "scopeKey" text, "inputHash" text) ON a."inputHash" = w."inputHash"
          WHERE a.id = links."askId" AND w."scopeKind" = scopes.kind AND w."scopeKey" = scopes.key
        )
      RETURNING links."askId", links."scopeKind", links."scopeKey"
    )
    DELETE FROM "Ask" a WHERE a.id IN (SELECT "askId" FROM unlinked)
      AND ${strandedAsk(sql`a`)}
      AND a.attempts = 0 AND a."claimToken" IS NULL
      AND a.executor IS DISTINCT FROM ${"external"} AND NOT a.hosted
      AND a."sentAt" IS NULL AND a."cancelledAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id
        AND NOT EXISTS (SELECT 1 FROM unlinked u WHERE u."askId" = s."askId"
          AND u."scopeKind" = s."scopeKind" AND u."scopeKey" = s."scopeKey"))`);
}

/**
 * An Ask nothing started or still references by id: queued, unclaimed or
 * past its claim deadline, and no Answer or image job naming it. With no
 * `AskScope` row it is stranded (the delete above, and the one-time cleanup).
 */
const strandedAsk = (a: SQL) =>
  sql`${a}.state = ${ASK.queued} AND (${a}."claimToken" IS NULL OR ${a}."claimDeadline" <= now())
    AND NOT EXISTS (SELECT 1 FROM "Answer" answer WHERE answer."askId" = ${a}.id)
    -- includes-deleted: a deleted image job still names its Ask by id.
    AND NOT EXISTS (SELECT 1 FROM "ImageProcessingJob" job WHERE job."askId" = ${a}.id)`;

/** One state read for every pending ask of this batch. */
export async function batchAsks(q: ApplyQuery, plans: readonly Plan[]) {
  const pending = plans.filter((plan) =>
    plan.gaps.some((gap) => gap.inputHash !== null),
  );
  if (!pending.length) return new Map<string, AskCondition[]>();
  const result = await q.execute<
    AskCondition & { kind: string; key: string }
  >(sql`
    SELECT s."scopeKind" AS kind, s."scopeKey" AS key, a."inputHash", a.state, a.attempts, a."maxAttempts", a."cancelledAt" IS NOT NULL AS cancelled,
      a.hosted, a."lastError"
    FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
    JOIN unnest(${orderedTextArrayParam(pending.map((plan) => plan.computed.scope.kind))}, ${orderedTextArrayParam(pending.map((plan) => plan.computed.scope.key))}) AS wanted(kind, key)
      ON s."scopeKind" = wanted.kind AND s."scopeKey" = wanted.key`);
  const byScope = new Map<string, AskCondition[]>();
  for (const row of result.rows) {
    const id = scopeId(row);
    const list = byScope.get(id) ?? [];
    list.push(row);
    byScope.set(id, list);
  }
  return byScope;
}

/**
 * An input-triggered run keeps accepted baselines. A scope it holds is
 * proposed from the computation approval applies: baseline hidden, then
 * released. Computed before the apply transaction opens.
 */
export async function heldProposals(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  computed: readonly Computed[],
  options: ApplyOptions,
): Promise<Proposals> {
  if (!keepsBaseline(options.intent)) return new Map();
  // A scope held only by its stored proposal is computed inside the apply,
  // which reads the proposals under the gate.
  const held = computed.filter((item) => {
    if (item.error !== null || !item.desired) return false;
    if (isMemberSweep(options.intent)) return true;
    if (item.desired.disagreements.length) return false;
    try {
      return holdsBaseline(
        item,
        differenceFor(item, options),
        options,
        new Set(),
      );
    } catch {
      // SILENT: the apply reports this scope's contract error itself.
      return false;
    }
  });
  if (!held.length) return new Map();
  // On a member sweep (`ordinaryVisit` is undefined), hiding baseline bindings
  // only affects scopes that actually read one; non-baselined scopes already
  // have the exact `keys` and `inputsHash` of their released derivation.
  const needsHidden = held.filter(
    (item) => !isMemberSweep(options.intent) || item.readBaseline,
  );
  const hidden = needsHidden.length
    ? await computeBatch(
        repositoryQueries(db),
        registry,
        reconciler,
        needsHidden.map((item) => item.scope),
        { db, locked: false, hideBaseline: true },
      )
    : [];
  const hiddenById = new Map(hidden.map((item) => [scopeId(item.scope), item]));
  return new Map(
    held.map((item) => {
      const id = scopeId(item.scope);
      return [id, hiddenById.get(id) ?? item];
    }),
  );
}

/** Choose the scope's publishable writes and its reviewable remainder together. */
export async function planScope(
  tx: Database,
  item: { computed: Computed; claim: ClaimedScope },
  options: ApplyOptions,
  drifted: ReadonlySet<string>,
  state: Awaited<ReturnType<typeof claimedRows>> extends Map<string, infer Row>
    ? Row | undefined
    : never,
  hidden: Computed | undefined,
): Promise<{ plan: Plan; proposal?: DriftPlan }> {
  const q = repositoryQueries(tx);
  const proposed =
    approvedPlan(options.intent, item.computed.scope)?.diff ??
    differenceFor(item.computed, options);
  const desired = item.computed.desired!;
  const wasHeld = drifted.has(scopeId(item.computed.scope));
  const match =
    keepsBaseline(options.intent) && !desired.disagreements.length
      ? await item.computed.reconciler.drift?.keyedMatch?.(
          tx,
          item.computed,
          proposed,
        )
      : null;
  const heldBaseline =
    !match &&
    (holdsBaseline(item.computed, proposed, options, drifted) ||
      ((wasHeld || isMemberSweep(options.intent)) &&
        !!hidden?.desired &&
        !noChangeDrift(item.computed, hidden)));
  const diff = heldBaseline
    ? decisionUpdates(item.computed, proposed)
    : proposed;
  const drift = heldBaseline
    ? await currentDriftPlan(
        tx,
        heldDrift(item.computed, hidden, proposed, diff),
      )
    : null;
  // A decision can settle the proposed change without accepting the released view.
  const clear =
    drift?.ruling === "clean" &&
    isEmptyDifference(withoutApplied(proposed, diff)) &&
    !newAttachments(item.computed).length &&
    !desired.gaps.some((gap) => gap.inputHash === null && !isDriftGap(gap));
  const held =
    drift && !clear
      ? {
          ...drift,
          ruling: drift.ruling === "clean" ? ("hold" as const) : drift.ruling,
        }
      : undefined;
  const shown = held ? await proposalOf(q, held) : undefined;
  // A member kept this exact proposal as recorded: the scope keeps its
  // baseline without reopening the proposal. A different proposal holds again.
  const kept =
    !!shown && (await keptRecorded(q, item.computed.scope, shown.proposalHash));
  const proposal = kept ? undefined : held;
  const fresh =
    proposal && shown
      ? [
          ...driftGaps(
            proposal.computed,
            proposal.ruling,
            shown,
            isMemberSweep(options.intent),
          ),
          ...desired.gaps.filter((gap) => !isDriftGap(gap)),
        ]
      : kept
        ? desired.gaps.filter((gap) => !isDriftGap(gap))
        : desired.gaps;
  const gaps = new Map(fresh.map((gap) => [gap.inputHash ?? gap.input, gap]));
  const acceptedOutput = hasAcceptedOutput(
    item.computed.owned,
    item.computed.storedBindings,
  );
  for (const gap of state?.gaps ?? []) {
    const linked =
      gap.inputHash !== null && state?.links.includes(gap.inputHash);
    if (
      linked ||
      (heldBaseline &&
        !isDriftGap(gap) &&
        // Fresh candidates replace the stored roster; on an unbooked scope,
        // fresh standing choices replace the stored ones.
        gap.roster !== "candidates" &&
        (acceptedOutput || gap.roster !== "standing") &&
        !gaps.has(gap.inputHash ?? gap.input))
    )
      gaps.set(gap.inputHash ?? gap.input, gap);
  }
  return {
    proposal,
    plan: {
      ...item,
      diff,
      ...(match && { match }),
      heldBaseline: heldBaseline && !clear,
      clearDrift: !heldBaseline || clear === true || kept,
      gaps: [...gaps.values()],
    },
  };
}

export async function queueChangedFollowups(
  q: ApplyQuery,
  registry: KernelRegistry,
  plans: readonly Plan[],
) {
  const followups: ScopeRef[] = [];
  const selfFollowups: ScopeRef[] = [];
  for (const plan of plans) {
    if (isEmptyDifference(plan.diff)) continue;
    const { emits, changeFollowups } = plan.computed.desired!;
    const scope = plan.computed.scope;
    const isSelf = (target: ScopeRef) => scopeId(target) === scopeId(scope);
    followups.push(...changeFollowups.filter((target) => !isSelf(target)));
    if (emits.some(isSelf) || changeFollowups.some(isSelf))
      selfFollowups.push(scope);
  }
  // Explicit follow-ups follow a published change, not implicit output invalidation.
  const queued = [];
  for (const [discovers, reason] of [
    [followups, "follow-up"],
    [selfFollowups, "self-follow-up"],
  ] as const) {
    if (discovers.length)
      queued.push(
        await withKernelApply(
          null,
          () => markDirty(q, registry, { keys: [], discovers, reason }),
          undefined,
          [],
        ),
      );
  }
  return queued;
}

export async function stampScopes(
  q: ApplyQuery,
  registry: KernelRegistry,
  visits: readonly PendingPublication[],
) {
  if (!visits.length) return [];
  const rows = await q.execute<ScopeRef & { gaps: KernelGap[] }>(sql`
    WITH wanted AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(
        visits.map(({ computed, claim }) => ({
          ...computed.scope,
          seq: claim.seq,
          token: claim.token,
          version: computed.reconciler.version,
          rules: computed.reconciler.rules,
          basis: computed.stampOnly?.legacy ? acceptanceBasis(computed) : null,
        })),
      )}::jsonb)
        AS w(kind text, key text, seq bigint, token uuid, version int, rules text, basis jsonb)
    ), retired AS (
      DELETE FROM "Drift" d USING wanted w, "ScopeState" s, "ScopeDirty" claim
      WHERE (d."scopeKind", d."scopeKey") = (w.kind, w.key)
        AND (s."scopeKind", s."scopeKey") = (w.kind, w.key)
        AND (claim."scopeKind", claim."scopeKey", claim.seq, claim."claimToken") =
          (w.kind, w.key, w.seq, w.token)
        AND s.gaps @> jsonb_build_array(jsonb_build_object('input', ${HELD_BASELINE_INPUT}::text))
        AND NOT d.difference @> '{"memberSweep":true}'::jsonb
        AND NOT EXISTS (
          SELECT FROM "EvidenceBinding" b
          WHERE (b."scopeKind", b."scopeKey") = (w.kind, w.key)
            AND b.basis = ${bindingBasis.enum.baseline} AND starts_with(b."eventKey", 'baseline:empty:')
        )
        AND (d.difference ? 'memberSweep' OR NOT EXISTS (
          SELECT FROM "RunStep" step JOIN "Run" r ON r.id = step."runId"
          WHERE ${notDeleted("r")}
            AND r.purpose = ${runPurpose.enum.sweep} AND r.trigger = ${runTrigger.enum.manual}
            AND step.key = 'reconcile_records'
            AND (
              EXISTS (
                SELECT FROM jsonb_array_elements_text(coalesce(step.cursor->'seen', '[]')) seen
                WHERE CASE WHEN pg_input_is_valid(seen, 'jsonb') THEN seen::jsonb END =
                  jsonb_build_array(w.kind, w.key)
              )
              OR EXISTS (
                SELECT FROM jsonb_array_elements(r.input->'families') family
                CROSS JOIN LATERAL jsonb_array_elements(family#>'{scope,scopes}')
                  WITH ORDINALITY AS items(item, position)
                WHERE items.position <= CASE WHEN pg_input_is_valid(step.cursor::text, ${"integer"}) THEN step.cursor::text::int END
                  AND family->>'family' = ${"reconciliation" satisfies SweepFamily}
                  AND item->>'kind' = w.kind AND item->>'key' = w.key
              )
            )
        ))
      RETURNING d."scopeKind" kind, d."scopeKey" key
    ), stamp_inputs AS (
      SELECT w.*, r.kind IS NOT NULL AS retired,
        CASE WHEN r.kind IS NULL THEN s.gaps ELSE coalesce((
          SELECT jsonb_agg(gap ORDER BY position)
          FROM jsonb_array_elements(s.gaps) WITH ORDINALITY AS held(gap, position)
          WHERE gap->>'input' <> ALL(${textArrayParam([...DRIFT_GAP_INPUTS])})
        ), '[]'::jsonb) END AS gaps
      FROM wanted w JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (w.kind, w.key)
      LEFT JOIN retired r USING (kind, key)
    ), stamped AS (
      UPDATE "ScopeState" s SET version = w.version, rules = w.rules,
        "errorClass" = NULL, error = NULL, gaps = w.gaps,
        "nextActor" = CASE WHEN w.retired THEN w.gaps->0->>'actor' ELSE s."nextActor" END,
        "firstGap" = CASE WHEN w.retired THEN w.gaps->0->>'input' ELSE s."firstGap" END,
        stage = CASE WHEN NOT w.retired AND s.stage NOT IN (${kernelStage.enum.working}, ${kernelStage.enum.stuck}) THEN s.stage
          WHEN w.gaps->0->>'actor' = 'you' OR w.gaps->0->>'kind' = ${"decision" satisfies KernelGap["kind"]} THEN ${kernelStage.enum.needs_you}
          WHEN w.gaps = '[]'::jsonb THEN ${kernelStage.enum.done} ELSE ${kernelStage.enum.waiting} END,
        "reconciliationBasis" = coalesce(w.basis, s."reconciliationBasis")
      FROM stamp_inputs w WHERE (s."scopeKind", s."scopeKey") = (w.kind, w.key)
      RETURNING w.kind, w.key, s.gaps
    ), done AS (
      DELETE FROM "ScopeDirty" d USING wanted w
      WHERE (d."scopeKind", d."scopeKey", d.seq, d."claimToken") = (w.kind, w.key, w.seq, w.token)
    ), released AS (
      UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = 0, attempts = 0, "lastError" = NULL
      FROM wanted w WHERE (d."scopeKind", d."scopeKey", d."claimToken") = (w.kind, w.key, w.token)
        AND d.seq <> w.seq
    ) SELECT * FROM stamped`);
  await syncWorkItemsForScopes(
    q,
    rows.rows.map(({ kind, key }) => ({ kind, key })),
    workItemConsumers(registry),
  );
  return rows.rows.map(({ kind, key, gaps }) =>
    outcome({ kind, key }, gaps.length ? "waiting" : "applied", gaps),
  );
}

/** Record a failed run: the claim settles through the classifier; the state keeps the raw error. */
export async function recordScopeFailure(
  q: ApplyQuery,
  reconciler: Reconciler,
  claimed: ClaimedScope,
  error: UnparsedError,
  consumers?: readonly WorkItemConsumer[],
): Promise<void> {
  const failure = await settleFailure(
    q,
    { table: "ScopeDirty", kind: claimed.kind, key: claimed.key },
    claimed.token,
    claimed.attempts,
    error,
  );
  if (failure.kind === "interrupted") return;
  const revivalFailed =
    isDeterministicPgError(error) ||
    ((failure.kind === "failed" || failure.kind === "isolated") &&
      claimed.attempts >= MAX_SCOPE_ATTEMPTS);
  await q
    .insert(scopeState)
    .values({
      scopeKind: claimed.kind,
      scopeKey: claimed.key,
      version: reconciler.version,
      rules: reconciler.rules,
      stage: revivalFailed ? "stuck" : "waiting",
      errorClass: failure.kind,
      error: rawError(error),
    })
    .onConflictDoUpdate({
      target: [scopeState.scopeKind, scopeState.scopeKey],
      // The failed visit ran these rules, so a version bump revives it once.
      set: {
        version: reconciler.version,
        rules: reconciler.rules,
        errorClass: failure.kind,
        error: rawError(error),
        ...(revivalFailed && { stage: "stuck" as const }),
      },
    });
  await syncWorkItemsForScopes(
    q,
    [{ kind: claimed.kind, key: claimed.key }],
    consumers,
  );
}

export async function settleTransientBatch(
  q: ApplyQuery,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  cause: UnparsedError,
): Promise<Outcome[]> {
  const error = rawError(cause);
  await settleTransientScopes(
    q,
    claimed,
    reconciler.version,
    reconciler.rules,
    cause,
  );
  return claimed.map(({ kind, key }) => ({
    ...outcome({ kind, key }, "failed"),
    cause,
    error,
  }));
}

/** Settle claimed scopes whose whole apply transaction failed. */
export async function settleBatchFailure(
  db: Database,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  error: UnparsedError,
  mode: WriteMode,
): Promise<Outcome[]> {
  const surfaced =
    mode === "member" && findPgError(error)?.code === "55P03"
      ? new HouseholdWriteBusyError(error)
      : error;
  // When running inside a caller's transaction whose connection dropped,
  // rethrow so the outer transaction aborts instead of querying a dead client.
  if (
    repositoryParentDatabase(db) !== undefined &&
    isTransientConnectionError(surfaced)
  )
    throw surfaced;
  const q = repositoryQueries(db);
  if (classifyWorkFailure(surfaced).kind === "transient")
    return settleTransientBatch(q, reconciler, claimed, surfaced);
  const outcomes: Outcome[] = [];
  for (const scope of claimed) {
    await recordScopeFailure(q, reconciler, scope, surfaced);
    outcomes.push(
      outcome({ kind: scope.kind, key: scope.key }, "failed", [], surfaced),
    );
  }
  return outcomes;
}
