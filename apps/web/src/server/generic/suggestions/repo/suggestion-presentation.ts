import { suggestionStatus } from "@cubby/schemas/ai";
import {
  type DataCheck,
  dataCheckKind,
  dataCheckPresentation,
  dataChecksByEntity,
} from "@cubby/schemas/data-quality";
import {
  type SuggestionColumnValue,
  type SuggestionCountsOut,
  type SuggestionImpact,
  type SuggestionListFamily,
  type SuggestionListFilters,
  type SuggestionListRow,
  type SuggestionRecordRef,
  type SuggestionStrength,
  type suggestionAction,
} from "@cubby/schemas/suggestion-list";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { suggestionCounts } from "~/server/generic/suggestions/repo/field-gaps";
import { canonicalJson } from "~/server/lib/canonical-json";

type ShortcodeEntity = SuggestionRecordRef["entity"];

/**
 * One Suggestion's list facts, read for every row in scope before any row is
 * hydrated: Strength, Impact and its family's declared relation columns.
 */
export type SuggestionKey = {
  family: SuggestionListFamily;
  suggestionId: string;
  status: z.infer<typeof suggestionStatus>;
  fingerprint: string | null;
  strength: SuggestionStrength;
  impact: SuggestionImpact[];
  createdAt: Date;
  columns: Record<string, SuggestionColumnValue | SuggestionColumnValue[]>;
  matchedRules: string[];
  automaticRule: string | null;
};

/** `records` is set when the caller filters by recordIds (resolved, maybe empty). */
export type SuggestionFamilyQuery = {
  filters: SuggestionListFilters;
  records?: { code: string; entity: ShortcodeEntity; id: string }[];
  suggestionIds?: readonly string[];
};

/** Push declared secondary-record matches into each family's indexed key read. */
export const suggestionIdScope = (
  ids: readonly string[] | undefined,
  column: SQL,
) => (ids ? sql`${column} = ANY(${uuidArrayParam(ids)})` : sql`true`);

export type SuggestionPendingCounts = Pick<
  SuggestionCountsOut["families"][number],
  "pending" | "strong" | "medium" | "weak"
>;

export const emptyPendingCounts = (): SuggestionPendingCounts => ({
  pending: 0,
  strong: 0,
  medium: 0,
  weak: 0,
});

/** What a review must name: the stored fingerprint, or the row itself when it has none. */
export const reviewKey = (row: {
  suggestionId: string;
  fingerprint: string | null;
}) => row.fingerprint ?? row.suggestionId;

/** What an application writes, by part name, as reviewed and as it is now. */
export type ApplicationTerms = { reviewed: object; current: object };

/** Part names whose canonical value differs between review and now. */
export function changedTerms({ reviewed, current }: ApplicationTerms) {
  const before = new Map(Object.entries(reviewed));
  const after = new Map(Object.entries(current));
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) =>
      canonicalJson(before.get(key) ?? null) !==
      canonicalJson(after.get(key) ?? null),
  );
}

type Action = z.infer<typeof suggestionAction>;
type RowOf<F extends SuggestionListFamily> = Extract<
  SuggestionListRow,
  { family: F }
>;

/** One family's browse columns; names match the declared filters and sorts. */
export type SuggestionFactQuery = {
  columns: Partial<Record<string, SQL>>;
  from: SQL;
  where: SQL;
};

type SuggestionOutcomes = {
  applied: number;
  rejected: number;
  superseded: number;
  resolved: number;
  fields: Awaited<ReturnType<typeof suggestionCounts>>;
};

/**
 * Presentation for one Suggestion family. Candidate matching, freshness
 * rechecks and apply authority stay with the family's review handler in
 * `suggestion-review.ts`; this adds listing, Strength and Impact.
 */
export type SuggestionFamilyPresentation<F extends SuggestionListFamily> = {
  /**
   * Browse columns for a family too large to read as keys. Only columns named
   * in `needs` have to be meaningful; rows are revalidated when paged in.
   */
  facts?: (
    query: SuggestionFamilyQuery,
    needs: ReadonlySet<string>,
  ) => SuggestionFactQuery | null;
  keys?: (
    db: Database,
    query: SuggestionFamilyQuery,
  ) => Promise<SuggestionKey[]>;
  /** Families with SQL facts can hydrate their page without re-reading keys. */
  pageRows?: (
    db: Database,
    ids: readonly string[],
    filters: SuggestionListFilters,
  ) => Promise<Map<string, RowOf<F>>>;
  /** Current rows by Suggestion id; a key whose evidence went stale is absent. */
  rows?: (
    db: Database,
    keys: readonly SuggestionKey[],
  ) => Promise<Map<string, RowOf<F>>>;
  outcomes: (
    db: Database,
    filters: SuggestionListFilters,
    records?: SuggestionFamilyQuery["records"],
  ) => Promise<SuggestionOutcomes>;
};

export const verbs = (...list: Action["verb"][]): Action[] =>
  list.map((verb) => ({ verb, ownerOnly: false }));

export const keyBase = (key: SuggestionKey) => ({
  id: key.suggestionId,
  suggestionId: key.suggestionId,
  fingerprint: reviewKey(key),
  strength: key.strength,
  impact: key.impact,
  matchedRules: key.matchedRules,
  automaticRule: key.automaticRule,
  createdAt: key.createdAt.toISOString(),
  columns: key.columns,
});

// ---------------------------------------------------------------- field

const fieldChecks = new Map<string, DataCheck[]>();
for (const [entity, checks] of Object.entries(dataChecksByEntity))
  for (const check of checks.options) {
    const placement = dataCheckPresentation[check].placement;
    if (
      dataCheckKind[check] === "defect" ||
      placement === null ||
      !("field" in placement)
    )
      continue;
    const key = `${entity}.${placement.field}`;
    fieldChecks.set(key, [...(fieldChecks.get(key) ?? []), check]);
  }
