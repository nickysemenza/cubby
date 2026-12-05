import {
  dataCheckMessage,
  dataExceptionReasonLabel,
  type DataCheck,
  type DataExceptionReason,
} from "@cubby/schemas/data-quality";
import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import {
  RESEARCH_EVIDENCE_ACTOR,
  workQueueGapChecks,
} from "@cubby/schemas/work-queue-policy";
import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { isResearchWaitReason } from "~/server/generic/data-quality/repo/exception-reasons";
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";

type WorkQualityKind = (typeof workQueueGapViews)[number]["entity"];

export const qualityWorkGaps = (
  kind: WorkQualityKind,
  checks: Readonly<Record<string, string>>,
  waits: readonly { check: DataCheck; reason: DataExceptionReason }[] = [],
): KernelGap[] => {
  const view = workQueueGapViews.find((view) => view.entity === kind)!;
  const research: KernelGap[] = (
    kind === "product" || kind === "vendor" ? [] : waits
  )
    .filter(({ reason }) => isResearchWaitReason(reason))
    .map(({ check, reason }) => ({
      kind: "evidence",
      input: `${dataExceptionReasonLabel[reason]}. Reopens on new evidence for this record. ${dataCheckMessage[check]}`,
      actor: RESEARCH_EVIDENCE_ACTOR,
      workClass: "evidence_wait",
      holdKind: null,
      cause: `quality.research-wait.${reason}`.slice(0, 64),
      roster: "stable",
      since: null,
      until: null,
      inputHash: null,
      actions: [],
    }));
  if (kind !== "email") return research;
  return [
    ...research,
    ...workQueueGapChecks(view).flatMap((check): KernelGap[] =>
      checks[check] === "gap"
        ? [
            {
              kind: "evidence",
              input:
                check === "email_original_missing"
                  ? "Waiting for the mailbox to supply the retained Email original."
                  : check === "email_relevance_undecided"
                    ? "Waiting for an original Email classification with retained proof."
                    : dataCheckMessage[check],
              cohort: check,
              actor: "source:mail import",
              workClass: "evidence_wait",
              holdKind: null,
              cause: `quality.${check}`.slice(0, 64),
              roster: "stable",
              since: null,
              until: null,
              inputHash: null,
              actions: [],
            },
          ]
        : [],
    ),
  ];
};

/** Publish a page's Work gaps in the same transaction as its derived inputs. */
export async function publishDerivedWorkGaps(
  db: Pick<RepositoryQueryClient, "execute">,
  scopeKind: "quality" | "productConversion",
  coveredKeys: readonly string[],
  rows: readonly { key: string; gaps: readonly KernelGap[] }[],
) {
  if (!coveredKeys.length) return;
  await db.execute(sql`
    WITH desired AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) d(key text, gaps jsonb)
      WHERE gaps <> '[]'::jsonb
    ), closed AS (
      DELETE FROM "ScopeState" s WHERE s."scopeKind" = ${scopeKind} AND s.rules = 'derived-work'
        AND s."scopeKey" = ANY(${textArrayParam(coveredKeys)})
        AND NOT EXISTS (SELECT 1 FROM desired WHERE key = s."scopeKey")
    ), stamped AS (
      SELECT d.key, jsonb_agg(g.gap || jsonb_build_object('since', coalesce(
        (SELECT old->>'since' FROM jsonb_array_elements(s.gaps) old
          WHERE old->>'cohort' IS NOT DISTINCT FROM g.gap->>'cohort'
            AND old->>'input' = g.gap->>'input' LIMIT 1),
        g.gap->>'since', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )) ORDER BY g.pos) AS gaps
      FROM desired d
      LEFT JOIN "ScopeState" s ON s."scopeKind" = ${scopeKind} AND s."scopeKey" = d.key
      CROSS JOIN LATERAL jsonb_array_elements(d.gaps) WITH ORDINALITY g(gap,pos)
      GROUP BY d.key
    )
    INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
    SELECT ${scopeKind}, key, 1, 'derived-work', ${"waiting"}, gaps->0->>'actor', gaps->0->>'input', gaps, now()
    FROM stamped ORDER BY key
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET gaps = excluded.gaps, stage = excluded.stage,
      "nextActor" = excluded."nextActor", "firstGap" = excluded."firstGap", "reconciledAt" = excluded."reconciledAt"
    WHERE "ScopeState".rules = 'derived-work' AND "ScopeState"."mergedIntoKey" IS NULL
      AND "ScopeState".gaps IS DISTINCT FROM excluded.gaps
  `);
  await syncWorkItemsForScopes(
    db,
    coveredKeys.map((key) => ({ kind: scopeKind, key })),
  );
}
