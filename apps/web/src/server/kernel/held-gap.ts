import { GROUP_ANSWER_FIELD, kernelGap } from "@cubby/schemas/kernel/stage";
import {
  gapWorkClass,
  kernelGapKind,
  memberHoldKind,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { isoText } from "~/server/kernel/sql-time";

import type { ScopeRef } from "./define";
import { driftSubject } from "./keys";

/** The member-facing input of a held change; Needs you clusters on it. */
const HELD_BASELINE_INPUT = "approval of the change to accepted records";

/** The input of a rewrite Cubby is approving under its money read-back. */
export const CUBBY_DRIFT_CHECK_INPUT =
  "Cubby's check that the change keeps recorded money";

const hold = memberHoldKind.enum;
const kind = kernelGapKind.enum;
const work = gapWorkClass.enum;

/** Classify persisted gaps from their declarations and current proposal. */
export function classifiedGapSql(
  gap: SQL,
  scopeKind: SQL,
  scopeKey: SQL,
  difference: SQL,
) {
  const content = (key: string) => sql`(${gap})->>${key}`;
  const actions = sql`coalesce((${gap})->'actions', '[]'::jsonb)`;
  const driftFields = sql`
    SELECT changes.table_name, field FROM (
      SELECT change->>'table' AS table_name, change->'to' AS values
      FROM jsonb_array_elements(${difference}->'updates') change
      UNION ALL
      SELECT change->>'table', change->'values'
      FROM jsonb_array_elements(${difference}->'inserts') change
    ) changes CROSS JOIN LATERAL jsonb_object_keys(changes.values) field`;
  const driftHold = sql`CASE
    WHEN EXISTS (SELECT FROM (${driftFields}) fields
                 WHERE field ~* '(amount|currency|price|cost|total|tax|discount|shipping|allocation|settlement|refund|payment)'
                    OR (table_name = 'FinancialTransaction' AND field = ANY(${textArrayParam(["kind", "status", "transactionDate", "postedDate"])}))
                    OR (table_name = 'Expense' AND field = ANY(${textArrayParam(["economicRole", "lineKind", "lineBasis"])})))
      OR EXISTS (SELECT FROM jsonb_array_elements(${difference}->'removals') change
                 WHERE change->>'table' IN ('FinancialTransaction', 'FinancialTransactionAllocation', 'Expense', 'Purchase'))
      THEN ${hold.settlement_conflict}
    WHEN EXISTS (SELECT FROM (${driftFields}) fields
                 WHERE field ~ '^(account|owner|identity|purchaser|vendor|ledgerParty|binding|orderId|transactionId|purchaseId|productId|brandId|expenseId|sourceId|targetId)' )
      OR coalesce(jsonb_array_length(${difference} #> '{ownership,add}'), 0)
       + coalesce(jsonb_array_length(${difference} #> '{ownership,remove}'), 0)
       + coalesce(jsonb_array_length(${difference} #> '{bindings,add}'), 0)
       + coalesce(jsonb_array_length(${difference} #> '{bindings,remove}'), 0)
       + coalesce(jsonb_array_length(${difference}->'rejections'), 0)
       + coalesce(jsonb_array_length(${difference}->'merges'), 0) > 0
      THEN ${hold.identity_ambiguity}
    END`;
  const holdKind = sql`CASE
    WHEN jsonb_array_length(${actions}) = 0 OR ${content("actor")} <> 'you' THEN NULL
    WHEN ${content("input")} = ${HELD_BASELINE_INPUT} THEN ${driftHold}
    WHEN ${content("workClass")} = ${work.member_hold}
      AND ${content("holdKind")} = ${hold.settlement_conflict}
      AND ((${scopeKind} = 'transferPair' AND ${content("input")} = 'which opposite bank event is the same transfer')
        OR (${scopeKind} = 'purchaseEvent' AND ${scopeKey} LIKE 'payment:%'
          AND ${content("input")} = 'which bank charge pays this order'))
      THEN ${hold.identity_ambiguity}
    WHEN ${content("workClass")} = ${work.member_hold} THEN ${content("holdKind")}
    WHEN ${content("workClass")} IS NOT NULL OR ${content("kind")} <> ${kind.decision} OR ${scopeKind} = 'fields' THEN NULL
    WHEN ${actions} @> '[{"channel":"identity"}]'::jsonb
      THEN CASE WHEN ${scopeKind} = 'transferPair' OR (${scopeKind} = 'purchaseEvent' AND ${scopeKey} LIKE 'payment:%')
        THEN ${hold.identity_ambiguity} ELSE ${hold.duplicate} END
    WHEN EXISTS (SELECT FROM jsonb_array_elements(${actions}) action
      WHERE action->>'field' IN ('accountId', 'vendorId', 'purchaseId', ${"link"}::text) OR action->>'field' LIKE 'link:%')
      THEN ${hold.identity_ambiguity}
    END`;
  return sql`SELECT (${gap}) || jsonb_build_object(
      'workClass', CASE WHEN classification.hold IS NOT NULL THEN ${work.member_hold}
        WHEN ${content("workClass")} IS NOT NULL THEN ${content("workClass")}
        WHEN ${content("kind")} IN (${kind.evidence}, ${kind.time}) THEN ${work.evidence_wait}
        WHEN ${content("kind")} = ${kind.answer} AND ${content("actor")} <> 'you' THEN ${work.evidence_wait}
        ELSE ${work.agent_work} END,
      'holdKind', classification.hold,
      'actor', CASE WHEN classification.hold IS NOT NULL THEN 'you'
        WHEN ${content("actor")} = 'you' AND ${content("kind")} = ${kind.evidence} THEN ${"cubby"}::text
        WHEN ${content("actor")} = 'you' THEN ${"agent"}::text
        ELSE ${content("actor")} END
    ) AS gap
    FROM LATERAL (SELECT (${holdKind}) AS hold OFFSET 0) classification`;
}

/** Classified, outstanding gaps for one live scope. Paid Ask retries have their own owner. */
export const openScopeGapsSql = (state: SQL, difference: SQL) => sql`
  SELECT detail.gap FROM jsonb_array_elements(${state}.gaps) stored(gap)
  CROSS JOIN LATERAL (${classifiedGapSql(sql`stored.gap`, sql`${state}."scopeKind"`, sql`${state}."scopeKey"`, difference)}) detail
  WHERE ${state}."mergedIntoKey" IS NULL AND detail.gap->>'askState' IS DISTINCT FROM ${kernelGap.shape.askState.unwrap().unwrap().enum.abandoned}::text
    AND detail.gap->>'inputHash' IS NULL
    AND NOT (detail.gap->'actions' @> ${JSON.stringify([{ field: GROUP_ANSWER_FIELD }])}::jsonb
      AND EXISTS (SELECT 1 FROM "ScopeDirty" dirty WHERE dirty."scopeKind"=${state}."scopeKind"
        AND dirty."scopeKey"=${state}."scopeKey"))`;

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
