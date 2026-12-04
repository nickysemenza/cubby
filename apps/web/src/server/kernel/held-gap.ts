import {
  HELD_BASELINE_INPUT,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { isoText } from "~/server/kernel/sql-time";

import type { ScopeRef } from "./define";
import { driftSubject } from "./keys";

/** The input of a rewrite Cubby is approving under its money read-back. */
export const CUBBY_DRIFT_CHECK_INPUT =
  "Cubby's check that the change keeps recorded money";

export const gapSinceSql = (gap: SQL, driftCreatedAt: SQL, fallback: SQL) =>
  sql`coalesce((${gap})->>'since',
    CASE WHEN (${gap})->>${"input"} = ANY(${textArrayParam(DRIFT_GAP_INPUTS)})
      THEN ${isoText(driftCreatedAt)} END, ${isoText(fallback)})`;

/**
 * The Member hold of a scope whose accepted baseline holds a proposed change
 * that Cubby's Drift rules leave to a member (ADR 0029 section 11), with the
 * approval it offers alongside the exact Drift proposal.
 */
export const heldBaselineGap = (
  scope: ScopeRef,
  proposalHash: string,
): KernelGap => ({
  kind: "decision",
  input: HELD_BASELINE_INPUT,
  actor: "you",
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
});

/** The inputs of the gaps a Drift proposal itself puts on its scope. */
export const DRIFT_GAP_INPUTS = [
  HELD_BASELINE_INPUT,
  CUBBY_DRIFT_CHECK_INPUT,
] as const;

/** Whether a gap is a Drift proposal's own, not one its reconciler raised. */
export const isDriftGap = (gap: Pick<KernelGap, "input">) =>
  DRIFT_GAP_INPUTS.some((input) => input === gap.input);

/** A rewrite Cubby approves itself in the next routine window. */
export const cubbyDriftCheckGap = (): KernelGap => ({
  kind: "evidence",
  input: CUBBY_DRIFT_CHECK_INPUT,
  actor: "cubby",
  workClass: "evidence_wait",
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
          since: null,
          until: null,
          actions: [],
          inputHash: null,
        },
      ];
