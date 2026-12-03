import {
  automaticDecisionListInput,
  automaticDecisionListOut,
  automaticDecisionRow,
} from "@cubby/schemas/automatic-decision";
import {
  suggestionFamily,
  feedbackVerdict,
  feedbackAuthority,
} from "@cubby/schemas/suggestion";
import { correctionAuthorityReceiptKinds } from "@cubby/schemas/suggestion-correction";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { automaticApplicationRule } from "~/server/generic/suggestions/repo/suggestion";
import { suggestionFamilies as reviewFamilyDeclarations } from "~/server/generic/suggestions/repo/suggestion-family-declarations";
import { isReviewFamily } from "~/server/generic/suggestions/repo/suggestion-record-discovery";
import { readSuggestionRecordRefs } from "~/server/generic/suggestions/repo/suggestion-reference-resolution";
import { touchingSuggestionIds } from "~/server/generic/suggestions/repo/suggestion-touching";
import { automaticSuggestionEligibility } from "~/server/generic/suggestions/repo/suggestion-work-tokens";

/**
 * Automatic history includes old pending projections, superseded decisions, and
 * subsequent Wrong grades.
 */
export async function listAutomaticDecisions(
  db: Database,
  raw: z.input<typeof automaticDecisionListInput>,
) {
  const input = automaticDecisionListInput.parse(raw);
  const resolved = input.recordIds
    ? await resolveShortcodes(db, input.recordIds)
    : null;
  const records = resolved
    ? [...resolved].map(([code, record]) => ({ code, ...record }))
    : undefined;
  const suggestionFamilyFilter =
    input.family && isReviewFamily(input.family) ? input.family : undefined;
  const rule = automaticApplicationRule(sql`s.id`);
  const touching = await touchingSuggestionIds(db, {
    records,
    eligibility: {
      kind: "automatic",
      family: suggestionFamilyFilter,
      appliedRule: automaticApplicationRule,
    },
  });
  if (touching?.size === 0)
    return automaticDecisionListOut.parse({
      items: [],
      totalCount: 0,
      nextOffset: null,
    });
  const reviewFilter =
    input.reviewStatus === "wrong"
      ? sql`AND latest.verdict = ${feedbackVerdict.enum.wrong}`
      : input.reviewStatus === "unreviewed"
        ? sql`AND latest.id IS NULL`
        : input.reviewStatus === "reviewed"
          ? sql`AND latest.id IS NOT NULL`
          : sql``;
  // Use the same admission and correction receipts for the count and page.
  const admission = touching
    ? sql`s.id = ANY(${uuidArrayParam([...touching])})`
    : sql`${automaticSuggestionEligibility(rule)}
        ${suggestionFamilyFilter ? sql`AND s.family = ${suggestionFamilyFilter}` : sql``}`;
  const source = sql`FROM "Suggestion" s
    LEFT JOIN LATERAL (SELECT f.id, f.verdict, f."createdAt"
      FROM jsonb_to_recordset(s.decisions) f(id text, verdict text, "createdAt" text, authority text, "operationId" text, metadata jsonb)
      WHERE f.authority = ${feedbackAuthority.enum.member} AND f."operationId" <> ${"decision"}
        AND f.metadata->>${"kind"} IS DISTINCT FROM ${correctionAuthorityReceiptKinds.enum.assessment_application}
      ORDER BY f."createdAt" DESC, f.id DESC LIMIT 1) latest ON true
    WHERE s.family NOT IN (${"field"}, ${"recommendation"}) AND ${admission} ${reviewFilter}`;
  const total = await unwrapDb(db).execute<{ count: number }>(
    sql`SELECT count(*)::int AS count ${source}`,
  );
  const rows = await unwrapDb(db).execute<{
    id: string;
    family: unknown;
    judgment: unknown;
    createdAt: Date | string;
    fingerprint: string | null;
    automaticRule: string | null;
    verdict: unknown;
    reviewedAt: Date | string | null;
  }>(
    sql`
    SELECT s.id, s.family, s.judgment, s."createdAt", s.fingerprint,
      ${rule} AS "automaticRule", latest.verdict,
      (latest."createdAt"::timestamptz AT TIME ZONE 'UTC') AS "reviewedAt"
    ${source} ORDER BY s."createdAt" DESC, s.id DESC LIMIT ${input.limit} OFFSET ${input.offset}`,
    "objects",
  );
  const stored = await readSuggestionRecordRefs(
    db,
    rows.map((row) => row.id),
  );
  const items = rows.map((row) => {
    const family = suggestionFamily.parse(row.family);
    if (!isReviewFamily(family))
      throw new Error(`${family} Suggestions are not automatic decisions`);
    const presentation = reviewFamilyDeclarations[family];
    const summary =
      "summarize" in presentation && presentation.summarize
        ? presentation.summarize(z.json().parse(row.judgment))
        : presentation.label;
    return automaticDecisionRow.parse({
      id: row.id,
      family,
      records: stored.get(row.id) ?? [],
      decision: row.judgment,
      applicationVerified: true,
      summary,
      createdAt: new Date(row.createdAt).toISOString(),
      fingerprint: row.fingerprint,
      automaticRule: row.automaticRule,
      verdict: row.verdict === null ? null : feedbackVerdict.parse(row.verdict),
      reviewedAt: row.reviewedAt
        ? new Date(row.reviewedAt).toISOString()
        : null,
      field: null,
      cause: null,
      correction: null,
    });
  });
  const totalCount = total.rows[0]?.count ?? 0;
  return automaticDecisionListOut.parse({
    items,
    totalCount,
    nextOffset:
      input.offset + items.length < totalCount
        ? input.offset + items.length
        : null,
  });
}
