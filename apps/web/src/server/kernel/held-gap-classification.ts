import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import {
  gapWorkClass,
  kernelGapKind,
  memberHoldKind,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import { visibleFieldGapSql } from "~/server/ai/policy/field-rules";
import { textArrayParam } from "~/server/db/helpers/array-param";
/** The member-facing input of a held change; Needs you clusters on it. */
export const HELD_BASELINE_INPUT = "approval of the change to accepted records";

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
    WHEN ${content("actor")} <> 'you' THEN NULL
    -- The Run report owns this approval form. Needs you links to the Run.
    WHEN ${scopeKind} = ${PREPARED_IMPORT_SCOPE}
      AND ${content("workClass")} = ${work.member_hold}
      AND ${content("holdKind")} = ${hold.identity_ambiguity}
      THEN ${hold.identity_ambiguity}
    WHEN jsonb_array_length(${actions}) = 0 THEN NULL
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
    FROM LATERAL (SELECT (${holdKind}) AS hold OFFSET 0) classification
    WHERE ${visibleFieldGapSql(scopeKind, gap)}`;
}
