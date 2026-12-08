import {
  HELD_BASELINE_INPUT,
  type GapWorkClass,
  type KernelGap,
  type MemberHoldKind,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { isoText } from "~/server/kernel/sql-time";

import type { ColumnRef, ScopeRef } from "./define";
import { driftSubject } from "./keys";

/** The input of a rewrite Cubby is approving under its money read-back. */
export const CUBBY_DRIFT_CHECK_INPUT =
  "Cubby's check that the change keeps recorded money";

export const gapSinceSql = (gap: SQL, driftCreatedAt: SQL, fallback: SQL) =>
  sql`coalesce((${gap})->>'since',
    CASE WHEN (${gap})->>${"input"} = ANY(${textArrayParam(DRIFT_GAP_INPUTS)})
      THEN ${isoText(driftCreatedAt)} END, ${isoText(fallback)})`;

/** The cause of a gap that waits on an ask's answer. */
export const askGapCause = (feature: string) => `ask.${feature}`;

type GapDeclaration = Pick<KernelGap, "kind" | "actor" | "actions"> & {
  holdKind?: MemberHoldKind | null;
  workClass?: GapWorkClass;
};

/**
 * Who works a gap, decided once by its producer. A member action makes a
 * hold only when it settles identity, ownership or an explicit hold; any
 * other member-facing gap goes to the agent, or to Cubby for evidence.
 */
export function gapClass(
  scope: ScopeRef,
  gap: GapDeclaration,
): Pick<KernelGap, "workClass" | "holdKind" | "actor"> {
  const holdKind = memberHold(scope, gap);
  if (holdKind) return { workClass: "member_hold", holdKind, actor: "you" };
  return {
    workClass:
      gap.workClass && gap.workClass !== "member_hold"
        ? gap.workClass
        : gap.kind === "evidence" ||
            gap.kind === "time" ||
            (gap.kind === "answer" && gap.actor !== "you")
          ? "evidence_wait"
          : "agent_work",
    holdKind: null,
    actor:
      gap.actor !== "you"
        ? gap.actor
        : gap.kind === "evidence"
          ? "cubby"
          : "agent",
  };
}

const IDENTITY_FIELDS = new Set([
  "accountId",
  "vendorId",
  "purchaseId",
  "link",
]);

function memberHold(
  scope: ScopeRef,
  gap: GapDeclaration,
): MemberHoldKind | null {
  if (gap.actor !== "you" || !gap.actions.length) return null;
  if (gap.workClass === "member_hold") return gap.holdKind ?? null;
  if (gap.workClass || gap.kind !== "decision" || scope.kind === "fields")
    return null;
  if (gap.actions.some((action) => action.channel === "identity"))
    return scope.kind === "transferPair" ||
      (scope.kind === "purchaseEvent" && scope.key.startsWith("payment:"))
      ? "identity_ambiguity"
      : "duplicate";
  return gap.actions.some(
    ({ field }) =>
      field !== null &&
      (IDENTITY_FIELDS.has(field) || field.startsWith("link:")),
  )
    ? "identity_ambiguity"
    : null;
}

const storedDifference = z.looseObject({
  inserts: z
    .array(
      z.looseObject({
        table: z.string(),
        values: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  updates: z
    .array(
      z.looseObject({
        table: z.string(),
        to: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  removals: z.array(z.looseObject({ table: z.string() })).default([]),
  rejections: z.array(z.unknown()).default([]),
  merges: z.array(z.unknown()).default([]),
  ownership: z
    .looseObject({
      add: z.array(z.unknown()).default([]),
      remove: z.array(z.unknown()).default([]),
    })
    .default({ add: [], remove: [] }),
  bindings: z
    .looseObject({
      add: z.array(z.unknown()).default([]),
      remove: z.array(z.unknown()).default([]),
    })
    .default({ add: [], remove: [] }),
  memberSweep: z.boolean().optional(),
});

/** The review classes a reconciler's write targets declare, by table name. */
function reviewColumns(writes: readonly ColumnRef[]) {
  const money = new Set<string>();
  const ownership = new Set<string>();
  const moneyRecords = new Set<string>();
  for (const target of writes) {
    if (!target.review) continue;
    for (const column of target.review.money)
      money.add(`${target.name}.${column}`);
    for (const column of target.review.ownership)
      ownership.add(`${target.name}.${column}`);
    if (target.review.moneyRecord) moneyRecords.add(target.name);
  }
  return { money, ownership, moneyRecords };
}

const storedBinding = z.looseObject({
  basis: z.string(),
  eventKey: z.string(),
});

/** Every binding the change gives up is an empty cutover baseline: the scope recorded nothing. */
const releasesOnlyEmptyBaseline = (removed: readonly unknown[]) =>
  removed.length > 0 &&
  removed.every((entry) => {
    const binding = storedBinding.safeParse(entry);
    return (
      binding.success &&
      binding.data.basis === "baseline" &&
      binding.data.eventKey.startsWith("baseline:empty:")
    );
  });

/**
 * The hold a held baseline is for, from its stored Drift difference and the
 * reviewing reconciler's declared write targets. A change of evidence
 * bindings alone touches no record or ownership and is never a member hold.
 * A first booking over an empty cutover baseline rewrites nothing recorded,
 * so it is identity ambiguity: the member says whether it is new history.
 * Otherwise money changes are a settlement conflict; ownership and structural
 * changes are a settlement conflict, or identity ambiguity after a member
 * sweep. Anything else is agent work.
 */
export function heldBaselineHold(
  difference: unknown,
  writes: readonly ColumnRef[],
): MemberHoldKind | null {
  const parsed = storedDifference.safeParse(difference);
  if (!parsed.success) return null;
  const change = parsed.data;
  const rewrites =
    change.updates.length +
    change.removals.length +
    change.rejections.length +
    change.merges.length +
    change.ownership.remove.length;
  if (!rewrites && !change.inserts.length && !change.ownership.add.length)
    return null;
  if (
    !rewrites &&
    change.inserts.length &&
    releasesOnlyEmptyBaseline(change.bindings.remove)
  )
    return "identity_ambiguity";
  const review = reviewColumns(writes);
  const fields = [
    ...change.updates.map(({ table, to }) => ({ table, values: to })),
    ...change.inserts,
  ].flatMap(({ table, values }) =>
    Object.keys(values).map((field) => `${table}.${field}`),
  );
  if (
    fields.some((field) => review.money.has(field)) ||
    change.removals.some(({ table }) => review.moneyRecords.has(table))
  )
    return "settlement_conflict";
  if (
    fields.some((field) => review.ownership.has(field)) ||
    change.ownership.add.length +
      change.ownership.remove.length +
      change.bindings.add.length +
      change.bindings.remove.length +
      change.rejections.length +
      change.merges.length >
      0
  )
    return change.memberSweep ? "identity_ambiguity" : "settlement_conflict";
  return null;
}

/** The cause of a held baseline's gap; a reconciler's `causes` revisions it. */
export const HELD_BASELINE_CAUSE = "kernel.held-baseline";

/**
 * The Member hold of a scope whose accepted baseline holds a proposed change
 * that Cubby's Drift rules leave to a member (ADR 0029 section 11), with the
 * approval it offers alongside the exact Drift proposal. `difference` is the
 * stored Drift difference it classifies against the reconciler's `writes`;
 * `causeRev` is the reconciler's revision of {@link HELD_BASELINE_CAUSE}.
 */
export const heldBaselineGap = (
  scope: ScopeRef,
  proposalHash: string,
  difference: unknown,
  writes: readonly ColumnRef[],
  causeRev?: number,
): KernelGap => {
  const holdKind = heldBaselineHold(difference, writes);
  return {
    kind: "decision",
    input: HELD_BASELINE_INPUT,
    cause: HELD_BASELINE_CAUSE,
    ...(causeRev !== undefined && { causeRev }),
    roster: "stable",
    ...(holdKind
      ? { workClass: "member_hold" as const, holdKind, actor: "you" as const }
      : {
          workClass: "agent_work" as const,
          holdKind: null,
          actor: "agent" as const,
        }),
    since: null,
    until: null,
    actions: [
      {
        channel: "assignment",
        kind: "set",
        subject: driftSubject(scope),
        field: "approval",
        value: { proposalHash },
        label: "Approve the change",
      },
      {
        channel: "assignment",
        kind: "set",
        subject: driftSubject(scope),
        field: "approval",
        value: { proposalHash, keepRecorded: true },
        label: "Keep as recorded",
      },
    ],
    inputHash: null,
  };
};

/** The inputs of the gaps a Drift proposal itself puts on its scope. */
export const DRIFT_GAP_INPUTS = [
  HELD_BASELINE_INPUT,
  CUBBY_DRIFT_CHECK_INPUT,
] as const;

/** Whether a gap is a Drift proposal's own, not one its reconciler raised. */
export const isDriftGap = (gap: Pick<KernelGap, "input">) =>
  DRIFT_GAP_INPUTS.some((input) => input === gap.input);

/**
 * Whether a held baseline keeps a stored gap its fresh visit did not emit.
 * Fresh candidates replace the stored roster; on an unbooked scope, fresh
 * standing choices replace the stored ones. A bumped cause revision ships its
 * producer's fix, so a gap from an older revision stands only when the fixed
 * producer emits it again, and a recheck of that cause converges.
 */
export function heldBaselineCarries(
  gap: Pick<KernelGap, "input" | "roster" | "cause" | "causeRev">,
  options: {
    acceptedOutput: boolean;
    causes: Readonly<Record<string, number>>;
  },
) {
  return (
    !isDriftGap(gap) &&
    gap.roster !== "candidates" &&
    (options.acceptedOutput || gap.roster !== "standing") &&
    (options.causes[gap.cause] ?? 0) <= (gap.causeRev ?? 0)
  );
}

/** A rewrite Cubby approves itself in the next routine window. */
export const cubbyDriftCheckGap = (): KernelGap => ({
  kind: "evidence",
  input: CUBBY_DRIFT_CHECK_INPUT,
  actor: "cubby",
  workClass: "evidence_wait",
  holdKind: null,
  cause: "kernel.drift-check",
  roster: "stable",
  since: null,
  until: null,
  actions: [],
  inputHash: null,
});

/**
 * A disagreement keeps the reconciler's own gaps. An unhandled disagreement
 * goes to agent investigation.
 */
export const disagreementGaps = (
  gaps: readonly KernelGap[],
  disagreements: readonly string[],
): KernelGap[] =>
  gaps.length
    ? [...gaps]
    : [
        {
          kind: "decision",
          input: disagreements[0] ?? HELD_BASELINE_INPUT,
          actor: "agent",
          workClass: "agent_work",
          holdKind: null,
          cause: "kernel.disagreement",
          roster: "stable",
          since: null,
          until: null,
          actions: [],
          inputHash: null,
        },
      ];
