import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { scopeState } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { sha256Text } from "~/server/lib/sha256-text";

import { recordEntity, type Computed } from "./compute";
import type { ScopeRef } from "./define";
import { noChangeDrift } from "./drift-ruling";
import { holdsHouseholdGate } from "./gate";
import { isDriftGap } from "./held-gap";
import {
  canonicalJson,
  rowKey,
  scopeDecisionKey,
  scopeId,
  scopeOwnerKey,
} from "./keys";
import { parseRevisions, revisionsOnce, revisionsSource } from "./reads";

type DeferredAsk = NonNullable<
  typeof scopeState.$inferSelect.deferredAsks
>[number];
type Missing = Computed["missing"][number];
type Evidence = DeferredAsk["evidence"];

export type DriftState = {
  rules: string | null;
  gaps: KernelGap[];
  stuck: boolean;
  deferredAsks: DeferredAsk[] | null;
  reconciliationBasis: typeof scopeState.$inferSelect.reconciliationBasis;
  links: string[];
  legacyCoveredEmits?: ScopeRef[];
};

export async function driftStates(
  q: Pick<RepositoryQueryClient, "execute">,
  scopes: readonly ScopeRef[],
  keys: readonly string[] = [],
) {
  if (!scopes.length)
    return {
      states: new Map<string, DriftState>(),
      revisions: new Map<string, number>(),
    };
  const result = await q.execute<
    DriftState &
      ScopeRef & {
        revs: Record<string, number | string> | null;
        held: boolean;
      }
  >(sql`
    SELECT wanted.kind, wanted.key, s.rules, coalesce(s.gaps, '[]'::jsonb) AS gaps,
      coalesce(s.stage = ${"stuck"}, false) AS stuck, s."deferredAsks", s."reconciliationBasis", ARRAY(
        SELECT a."inputHash" FROM "AskScope" l JOIN "Ask" a ON a.id = l."askId"
        WHERE l."scopeKind" = wanted.kind AND l."scopeKey" = wanted.key
      ) AS links,
      ${keys.length ? sql`${revisionsOnce} AS revs, ${holdsHouseholdGate} AS held` : sql`NULL AS revs, true AS held`}
    FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) AS wanted(kind text, key text)
    LEFT JOIN "ScopeState" s ON s."scopeKind" = wanted.kind AND s."scopeKey" = wanted.key
    ${keys.length ? sql`CROSS JOIN ${revisionsSource(keys)}` : sql``}`);
  if (!result.rows[0]?.held)
    throw new Error("A Drift snapshot requires the household write gate");
  return {
    states: new Map(result.rows.map((row) => [scopeId(row), row])),
    revisions: parseRevisions(keys, result.rows.find((row) => row.revs)?.revs),
  };
}

export const nonDriftGaps = (gaps: readonly KernelGap[]) =>
  gaps.filter((gap) => !isDriftGap(gap));

/** A targeted scan leaves gaps it cannot account for to ordinary reconciliation. */
export function canReclassifyStoredGaps(
  mode: "sweep" | "refresh" | "reclassify",
  visible: Computed,
  state: DriftState | undefined,
  deferrals: ReadonlySet<string> | undefined,
) {
  if (mode !== "reclassify") return true;
  const currentGaps = visible.desired?.gaps ?? [];
  return nonDriftGaps(state?.gaps ?? []).every(
    (old) =>
      (old.inputHash !== null &&
        (state?.links.includes(old.inputHash) ||
          deferrals?.has(old.inputHash))) ||
      currentGaps.some(
        (current) =>
          current.inputHash === old.inputHash &&
          current.input === old.input &&
          current.actor === old.actor &&
          current.kind === old.kind,
      ),
  );
}

/** The stored gap for a linked Ask owns its retry actions and its outcome. */
export function keptGaps(
  state: DriftState | undefined,
  fresh: readonly KernelGap[],
  linkedOnly = false,
) {
  const previous = nonDriftGaps(state?.gaps ?? []);
  const matching = (left: KernelGap, right: KernelGap) =>
    left.inputHash || right.inputHash
      ? left.inputHash === right.inputHash
      : left.input === right.input;
  const unique = [
    ...new Map(fresh.map((gap) => [gap.inputHash ?? gap.input, gap])).values(),
  ];
  const freshWithLinked = unique.map(
    (gap) =>
      previous.find(
        (old) =>
          old.inputHash !== null &&
          state?.links.includes(old.inputHash) &&
          matching(old, gap),
      ) ?? gap,
  );
  return [
    ...freshWithLinked,
    ...previous.filter(
      (old) =>
        (!linkedOnly ||
          (!!old.inputHash && state?.links.includes(old.inputHash))) &&
        !fresh.some((gap) => matching(old, gap)),
    ),
  ];
}

/** Keep a stuck linked Ask's stage when the Drift gap itself retires. */
export function keepsStuckAsk(
  state: DriftState | undefined,
  gaps: readonly KernelGap[],
): boolean {
  return gaps.some(
    (gap) =>
      gap.askState === "unknown" ||
      (!!state?.stuck &&
        !!gap.inputHash &&
        state.links.includes(gap.inputHash)),
  );
}

const identify = (ask: Missing) => ({
  feature: ask.kind.feature,
  identity: canonicalJson(
    ask.evidence ??
      (ask.kind.evidenceIdentity
        ? ask.kind.evidenceIdentity(ask.envelope.input)
        : ask.envelope.input),
  ),
});

const askKey = ({
  feature,
  identity,
}: Pick<DeferredAsk, "feature" | "identity">) =>
  canonicalJson([feature, identity]);

/** The last published view's evidence, excluding shared invalidation and answer keys. */
export function scopeEvidence(
  entry: Computed,
  decisionRevision: number,
): Evidence {
  const recordId = entry.scope.key.split(":").at(-1);
  const facts: [string, string][] = [
    [scopeDecisionKey(entry.scope), String(decisionRevision)],
    ...[...entry.keys].flatMap(([key, revision]): [string, string][] =>
      key.startsWith("row:") && key.split(":").at(-1) === recordId
        ? [[key, String(revision)]]
        : [],
    ),
    ...[...entry.observations].map(([key, observations]): [string, string] => [
      `facts:${key}`,
      canonicalJson(observations.map((fact) => fact.id).sort()),
    ]),
    ...entry.reconciler.writes.map((target): [string, string] => [
      `owned:${target.name}`,
      sha256Text(
        canonicalJson(
          entry.owned
            .filter((row) => row.target.name === target.name)
            .sort((left, right) => left.entityId.localeCompare(right.entityId))
            .map(({ entityId, rejected, stored }) => ({
              entityId,
              rejected,
              stored,
            })),
        ),
      ),
    ]),
    ...[...entry.references].map(([ref, value]): [string, string] => [
      `reference:${ref}`,
      value,
    ]),
  ];
  return facts.sort(([a], [b]) => a.localeCompare(b));
}

export function hasNewEmits(computed: Computed, state: DriftState | undefined) {
  return hasUncoveredEmits(
    computed.scope,
    computed.desired?.emits ?? [],
    state,
  );
}

export function hasUncoveredEmits(
  source: ScopeRef,
  emits: readonly ScopeRef[],
  state: DriftState | undefined,
) {
  const published = new Set(
    (state?.reconciliationBasis?.emits ?? state?.legacyCoveredEmits)?.map(
      scopeId,
    ),
  );
  return emits.some(
    (scope) =>
      scopeId(scope) !== scopeId(source) && !published.has(scopeId(scope)),
  );
}

/**
 * Legacy proposals recorded intended emits, while ScopeDep recorded reads.
 * An intended emit is covered only if its exact target already has work or
 * has reconciled since the source and still reads an output of that source.
 */
export async function coverLegacyEmits(
  q: Pick<RepositoryQueryClient, "execute">,
  pairs: readonly { visible: Computed; hidden: Computed }[],
  states: Map<string, DriftState>,
) {
  const candidates = pairs.flatMap(({ visible, hidden }) => {
    const source = visible.scope;
    if (states.get(scopeId(source))?.reconciliationBasis) return [];
    const keys = [
      scopeOwnerKey(source),
      ...visible.owned
        .filter((row) => !row.rejected && row.stored && !row.stored.deletedAt)
        .flatMap(({ target, entityId }) => [
          rowKey(target.name, entityId),
          `record:${recordEntity(target)}:${entityId}`,
        ]),
    ];
    return [
      ...new Map(
        [...(visible.desired?.emits ?? []), ...(hidden.desired?.emits ?? [])]
          .filter((target) => scopeId(target) !== scopeId(source))
          .map((target) => [scopeId(target), target]),
      ).values(),
    ].map((target) => ({ source, target, keys }));
  });
  if (!candidates.length) return;
  const covered = await q.execute<{ source: ScopeRef; target: ScopeRef }>(sql`
    SELECT c.source, c.target
    FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
      AS c(source jsonb, target jsonb, keys jsonb)
    JOIN "Drift" p ON p."scopeKind" = c.source->>'kind' AND p."scopeKey" = c.source->>'key'
    JOIN "ScopeState" s ON s."scopeKind" = p."scopeKind" AND s."scopeKey" = p."scopeKey"
    WHERE (p.difference->'emits') @> jsonb_build_array(c.target)
      AND (
        EXISTS (SELECT 1 FROM "ScopeDirty" d
          WHERE d."scopeKind" = c.target->>'kind' AND d."scopeKey" = c.target->>'key')
        OR EXISTS (
          SELECT 1 FROM "ScopeState" t JOIN "ScopeDep" dep
            ON dep."scopeKind" = t."scopeKind" AND dep."scopeKey" = t."scopeKey"
          WHERE t."scopeKind" = c.target->>'kind' AND t."scopeKey" = c.target->>'key'
            AND t."mergedIntoKey" IS NULL AND t.error IS NULL
            AND t."reconciledAt" >= s."reconciledAt"
            AND c.keys ? dep.key
        )
      )`);
  for (const { source, target } of covered.rows) {
    const state = states.get(scopeId(source));
    if (state) (state.legacyCoveredEmits ??= []).push(target);
  }
}

/** A changed read shape alone does not prove that a fact changed. */
export function evidenceChanged(previous: Evidence, current: Evidence) {
  const known = new Map(previous);
  return current.some(
    ([key, value]) => known.has(key) && known.get(key) !== value,
  );
}

function askDeferrals(
  state: DriftState | undefined,
  asks: readonly Missing[],
  evidence: Evidence,
) {
  const entries = new Map(
    (state?.deferredAsks ?? []).map((entry) => [askKey(entry), entry]),
  );
  const deferred = new Set<string>();
  const lifted = new Set<string>();
  const retained = new Set<string>();
  const added = new Map<string, DeferredAsk>();
  const filings = new Map<string, Missing>();
  for (const ask of asks) {
    if (ask.fill || state?.links.includes(ask.inputHash)) continue;
    const identity = identify(ask);
    const key = askKey(identity);
    const prior = entries.get(key);
    if (prior && evidenceChanged(prior.evidence, evidence)) {
      lifted.add(ask.inputHash);
      filings.set(key, ask);
      continue;
    }
    deferred.add(ask.inputHash);
    if (prior) retained.add(ask.inputHash);
    added.set(key, {
      ...identity,
      evidence,
    });
  }
  return {
    deferred,
    lifted,
    filings: [...filings.values()],
    retained,
    added: [...added.values()],
  };
}

/** Retain only unfiled questions this computation still requests. */
export function pruneDeferrals(
  state: DriftState | undefined,
  missing: readonly Missing[],
  filed: readonly Missing[] = [],
) {
  const requested = new Set(
    missing
      .filter((ask) => !state?.links.includes(ask.inputHash))
      .map((ask) => askKey(identify(ask))),
  );
  for (const ask of filed) requested.delete(askKey(identify(ask)));
  return (
    state?.deferredAsks?.filter((entry) => requested.has(askKey(entry))) ?? []
  );
}

export function allMissing(visible: Computed, hidden: Computed | undefined) {
  return [
    ...new Map(
      [...(hidden?.desired ? hidden.missing : []), ...visible.missing].map(
        (ask) => [ask.inputHash, ask],
      ),
    ).values(),
  ];
}

/** Both views must agree on the independent Evidence waits in their stored order. */
export function preservesIndependentWaits(
  visible: Computed,
  hidden: Computed,
  state: DriftState | undefined,
) {
  const independent = (gaps: readonly KernelGap[]) =>
    nonDriftGaps(gaps).filter((gap) => gap.inputHash === null);
  const stored = independent(state?.gaps ?? []);
  if (
    !stored.length ||
    stored.some(
      (gap) =>
        gap.kind !== "evidence" ||
        (gap.actor !== "agent" && !gap.actor.startsWith("source:")),
    )
  )
    return false;
  // Recording time belongs to the stored wait. Compare the obligation itself.
  const obligation = (gaps: readonly KernelGap[]) =>
    canonicalJson(independent(gaps).map((gap) => ({ ...gap, since: null })));
  const expected = obligation(stored);
  return [visible, hidden].every(
    (view) => obligation(view.desired?.gaps ?? []) === expected,
  );
}

/** Both views must agree there is no publishable effect or new independent gap. */
export function noChangeAsks(
  visible: Computed,
  hidden: Computed,
  state: DriftState | undefined,
  evidence: Evidence,
  preserveIndependent = false,
) {
  if (hasNewEmits(visible, state) || hasNewEmits(hidden, state)) return null;
  if (!noChangeDrift(visible, hidden)) return null;
  const gaps = [
    ...(visible.desired?.gaps ?? []),
    ...(hidden.desired?.gaps ?? []),
  ];
  const missing = allMissing(visible, hidden);
  const knownAsks = new Set([
    ...(state?.links ?? []),
    ...missing.map((ask) => ask.inputHash),
  ]);
  if (
    nonDriftGaps(gaps).some((gap) =>
      gap.inputHash === null
        ? !preserveIndependent
        : !knownAsks.has(gap.inputHash),
    )
  )
    return null;
  if (missing.some((ask) => ask.fill)) return null;
  return {
    missing,
    ...askDeferrals(state, missing, evidence),
  };
}

export function hasIndependentGap(gaps: readonly KernelGap[]) {
  return nonDriftGaps(gaps).some((gap) => gap.inputHash === null);
}

export function canDeferDriftAsks(
  state: DriftState | undefined,
  evidence: Evidence,
  preserveIndependent = false,
) {
  const basis = state?.reconciliationBasis;
  return (
    (!basis ||
      (basis.evidence !== null &&
        !evidenceChanged(basis.evidence, evidence))) &&
    (preserveIndependent || !hasIndependentGap(state?.gaps ?? []))
  );
}

/** The new filings and their gaps, after the full plan has cleared holds. */
export function filingsAfterDeferral(
  visible: Computed,
  hidden: Computed | undefined,
  deferrals: ReturnType<typeof noChangeAsks>,
) {
  const gaps = [...(visible.desired?.gaps ?? [])];
  if (!deferrals) return { missing: visible.missing, gaps };
  const { retained, lifted, filings } = deferrals;
  const fresh = new Set(filings.map((ask) => ask.inputHash));
  const missing = [
    ...visible.missing.filter(
      (ask) => !retained.has(ask.inputHash) && !lifted.has(ask.inputHash),
    ),
    ...filings,
  ];
  const retainedGaps = gaps.filter(
    (gap) =>
      !gap.inputHash ||
      (!retained.has(gap.inputHash) && !lifted.has(gap.inputHash)),
  );
  const newGaps = new Map(
    [...(hidden?.desired?.gaps ?? []), ...gaps].flatMap((gap) =>
      gap.inputHash && fresh.has(gap.inputHash)
        ? [[gap.inputHash, gap] as const]
        : [],
    ),
  );
  return { missing, gaps: [...retainedGaps, ...newGaps.values()] };
}
