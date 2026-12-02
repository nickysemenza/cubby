import {
  automaticDecisionListInput,
  automaticDecisionListOut,
  automaticDecisionRow,
} from "@cubby/schemas/automatic-decision";
import {
  suggestionFamily,
  feedbackVerdict,
  feedbackAuthority,
  mailDecisionFamily,
} from "@cubby/schemas/suggestion";
import { correctionAuthorityReceiptKinds } from "@cubby/schemas/suggestion-correction";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { workReadPageSize } from "~/server/db/work-read-budget";
import {
  mailAutomaticDecisionBranches,
  mailDecisionPresentation,
} from "~/server/domains/purchase-import/repo/mail-automatic-decisions";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { automaticApplicationRule } from "~/server/generic/suggestions/repo/suggestion";
import { suggestionFamilies as reviewFamilyDeclarations } from "~/server/generic/suggestions/repo/suggestion-family-declarations";
import { isReviewFamily } from "~/server/generic/suggestions/repo/suggestion-record-discovery";
import {
  readSuggestionRecordRefs,
  resolveStoredRecordRefs,
} from "~/server/generic/suggestions/repo/suggestion-reference-resolution";
import { touchingSuggestionIds } from "~/server/generic/suggestions/repo/suggestion-touching";
import { automaticSuggestionEligibility } from "~/server/generic/suggestions/repo/suggestion-work-tokens";
import { jsonCursor } from "~/server/lib/json-cursor";
import { sha256Text } from "~/server/lib/sha256-text";

/**
 * Automatic history includes old pending projections, superseded decisions, and
 * subsequent Wrong grades. Mail decisions read from their domain owners.
 */
const ledgerKey = z.object({ at: z.string(), id: z.string() });
const historyCursor = jsonCursor(
  z.object({ scope: z.string(), after: ledgerKey, through: ledgerKey }),
  { prefix: "automatic1.", invalid: "Invalid automatic decisions cursor" },
);

export async function listAutomaticDecisions(
  db: Database,
  raw: z.input<typeof automaticDecisionListInput>,
) {
  const input = automaticDecisionListInput.parse(raw);
  const { cursor, limit: requested, ...filters } = input;
  const scope = sha256Text(JSON.stringify(filters));
  const position = cursor ? historyCursor.decode(cursor) : null;
  if (position && position.scope !== scope)
    throw new Error("Automatic history cursor belongs to another selection");
  const resolved = input.recordIds
    ? await resolveShortcodes(db, input.recordIds)
    : null;
  const records = resolved
    ? [...resolved].map(([code, record]) => ({ code, ...record }))
    : undefined;
  const mailFamily = mailDecisionFamily.safeParse(input.family).data;
  const suggestionFamilyFilter =
    input.family && isReviewFamily(input.family) ? input.family : undefined;
  const includesSuggestions = !mailFamily;
  const rule = automaticApplicationRule(sql`s.id`);
  const touching = includesSuggestions
    ? await touchingSuggestionIds(db, {
        records,
        eligibility: {
          kind: "automatic",
          family: suggestionFamilyFilter,
          appliedRule: automaticApplicationRule,
        },
      })
    : null;
  const reviewFilter =
    input.reviewStatus === "wrong"
      ? sql`AND latest.verdict = ${feedbackVerdict.enum.wrong}`
      : input.reviewStatus === "unreviewed"
        ? sql`AND latest.id IS NULL`
        : input.reviewStatus === "reviewed"
          ? sql`AND latest.id IS NOT NULL`
          : sql``;
  const branches: SQL[] = [];
  if (includesSuggestions && touching?.size !== 0) {
    // Record-scoped discovery has already proved automatic admission. Repeating
    // it here validates the same correction receipts for the count and page.
    const admission = touching
      ? sql`s.id = ANY(${uuidArrayParam([...touching])})`
      : sql`${automaticSuggestionEligibility(rule)}
        ${suggestionFamilyFilter ? sql`AND s.family = ${suggestionFamilyFilter}` : sql``}`;
    const from = sql`FROM "Suggestion" s
      LEFT JOIN LATERAL (SELECT f.id, f.verdict, f."createdAt"
        FROM jsonb_to_recordset(s.decisions) f(id text, verdict text, "createdAt" text, authority text, "operationId" text, metadata jsonb)
        WHERE f.authority = ${feedbackAuthority.enum.member} AND f."operationId" <> ${"decision"}
          AND f.metadata->>${"kind"} IS DISTINCT FROM ${correctionAuthorityReceiptKinds.enum.assessment_application}
        ORDER BY f."createdAt" DESC, f.id DESC LIMIT 1) latest ON true`;
    branches.push(sql`SELECT s.id, s.family::text AS family, s.judgment, s."createdAt", s.fingerprint,
        ${rule} AS "automaticRule", true AS "applicationVerified", latest.verdict,
        (latest."createdAt"::timestamptz AT TIME ZONE 'UTC') AS "reviewedAt", s.active, s.status,
        s."createdAt" AS "sortAt", NULL::jsonb AS refs
        ${from} WHERE s.family NOT IN (${"field"}, ${"recommendation"}) AND ${admission} ${reviewFilter}`);
  }
  if (mailFamily || !input.family)
    for (const branch of mailAutomaticDecisionBranches({
      family: mailFamily,
      records,
      reviewFilter,
    }))
      branches.push(branch);
  if (!branches.length)
    return automaticDecisionListOut.parse({
      items: [],
      totalCount: 0,
      nextCursor: null,
    });
  const relation = sql.join(
    branches.map((branch) => sql`(${branch})`),
    sql` UNION ALL `,
  );
  const population = sql`SELECT * FROM (${relation}) decisions ${position ? sql`WHERE ("sortAt",id) <= (${position.through.at}::timestamp,${position.through.id})` : sql``}`;
  const limit = workReadPageSize(requested);
  type HistoryRow = {
    id: string;
    seekAt: string;
    family: unknown;
    judgment: unknown;
    createdAt: Date | string;
    fingerprint: string | null;
    automaticRule: string | null;
    verdict: unknown;
    reviewedAt: Date | string | null;
    active: boolean;
    status: string;
    applicationVerified: boolean;
    refs: unknown;
  };
  const [result] = await unwrapDb(db).execute<{
    total: number;
    items: HistoryRow[];
  }>(
    sql`WITH eligible AS MATERIALIZED (${population}), page AS (
      SELECT *, "sortAt"::text AS "seekAt" FROM eligible
      ${position ? sql`WHERE ("sortAt",id)<(${position.after.at}::timestamp,${position.after.id})` : sql``}
      ORDER BY "sortAt" DESC, id DESC LIMIT ${limit + 1}
    ) SELECT (SELECT count(*)::int FROM eligible) AS total,
      coalesce(jsonb_agg(to_jsonb(page) || jsonb_build_object('createdAt', "createdAt" AT TIME ZONE 'UTC', 'reviewedAt', "reviewedAt" AT TIME ZONE 'UTC') ORDER BY "sortAt" DESC, id DESC), '[]'::jsonb) AS items FROM page`,
    "objects",
  );
  const totalCount = result?.total ?? 0;
  const rows = result?.items ?? [];
  const more = rows.length > limit;
  if (more) rows.pop();
  const suggestionIds = rows
    .filter((row) => row.refs === null)
    .map((row) => row.id);
  const stored = await readSuggestionRecordRefs(db, suggestionIds);
  const mailRefs = await resolveStoredRecordRefs(
    db,
    rows.flatMap((row) =>
      row.refs === null ? [] : [{ id: row.id, refs: row.refs }],
    ),
  );
  const items = rows.map((row) => {
    const family = suggestionFamily.parse(row.family);
    const mail = mailDecisionFamily.safeParse(family).data;
    if (!mail && !isReviewFamily(family))
      throw new Error(`${family} Suggestions are not automatic decisions`);
    const presentation = mail
      ? mailDecisionPresentation[mail]
      : isReviewFamily(family)
        ? reviewFamilyDeclarations[family]
        : null;
    const summary =
      presentation && "summarize" in presentation && presentation.summarize
        ? presentation.summarize(z.json().parse(row.judgment))
        : isReviewFamily(family)
          ? reviewFamilyDeclarations[family].label
          : family;
    return automaticDecisionRow.parse({
      id: row.id,
      family,
      records: (mail ? mailRefs : stored).get(row.id) ?? [],
      decision: row.judgment,
      applicationVerified: row.applicationVerified,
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
      correction:
        row.active &&
        row.status !== "applied" &&
        presentation &&
        "correction" in presentation
          ? presentation.correction
          : null,
    });
  });
  const last = rows.at(-1),
    first = rows[0];
  return automaticDecisionListOut.parse({
    ...(more && requested > limit && { partialReason: "time_budget" }),
    items,
    totalCount,
    nextCursor:
      more && first && last
        ? historyCursor.encode({
            scope,
            after: { at: last.seekAt, id: last.id },
            through: position?.through ?? { at: first.seekAt, id: first.id },
          })
        : null,
  });
}
