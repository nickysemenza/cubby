import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import {
  type ExpenseFlowSankeyInput,
  type ExpenseFlowSankeyLink,
  type ExpenseFlowSankeyNode,
  type ExpenseFlowSankeyOut,
  HOUSEHOLD_PROJECT_SHORTCODE,
} from "@cubby/schemas/project";
import { and, asc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { expenseDerivedReadSql } from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { prepareExpenseDerivedRead } from "~/domains/expense/server/repo/lookup";
import {
  buildExpenseContributionWeightsSql,
  checkDirtyExpenseContributions,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, ledgerParty, project } from "~/server/db/schema";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji";

import {
  rootSpendingCategoryBucketFilter,
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "./spending-category-root";

const RANKED_BUCKETS = 8;
const OTHER = "other";
const NONE = "none";
const UNKNOWN = "unknown";

type Bucket = {
  id: string;
  label: string;
  filter: Record<string, string> | null;
};
type Funder = {
  key: string;
  label: string;
  kind: string | null;
  weight: bigint;
};

/**
 * Split `cents` across weights in whole cents by largest remainder, ties to
 * the earlier weight, so a path never gains or loses a cent of its share.
 */
const splitCents = (cents: bigint, weights: readonly bigint[]) => {
  const total = weights.reduce((sum, weight) => sum + weight, 0n);
  const sign = cents < 0n ? -1n : 1n;
  const amount = cents * sign;
  const parts = weights.map((weight, index) => ({
    index,
    base: (amount * weight) / total,
    remainder: (amount * weight) % total,
  }));
  let leftover = amount - parts.reduce((sum, part) => sum + part.base, 0n);
  for (const part of [...parts].sort((a, b) =>
    a.remainder === b.remainder
      ? a.index - b.index
      : a.remainder > b.remainder
        ? -1
        : 1,
  )) {
    if (leftover === 0n) break;
    part.base += 1n;
    leftover -= 1n;
  }
  return parts.map((part) => part.base * sign);
};

/**
 * Apportion one Expense's shares given precomputed non-negative per-party
 * absolute totals whose sum equals `|sum(shares)|`, using Proportional Floor +
 * Residual Interval Overlap — mathematically identical to
 * `expenseAllocationRelationWithAttribution` in `plot/server/sources/expense.ts`.
 */
const apportionSharesWithPartyTotals = (
  shares: readonly bigint[],
  absPartyTotals: readonly bigint[],
): bigint[][] => {
  const total = shares.reduce((sum, cents) => sum + cents, 0n);
  const sign = total < 0n ? -1n : 1n;
  // The joint allocator gives every share its source Expense's sign; mixed signs
  // cannot occur within one Expense.
  if (shares.some((cents) => cents * sign < 0n))
    throw new Error(
      `Expense allocation shares have mixed signs: ${shares.join(", ")}`,
    );
  const absTotal = total * sign;
  if (absTotal === 0n) {
    return shares.map(() => absPartyTotals.map(() => 0n));
  }
  const absShares = shares.map((cents) => cents * sign);
  const bases = absShares.map((s) =>
    absPartyTotals.map((p) => (s * p) / absTotal),
  );
  const rowStarts: bigint[] = [];
  const rowEnds: bigint[] = [];
  let rCursor = 0n;
  for (let j = 0; j < absShares.length; j++) {
    const rowSum = bases[j]!.reduce((acc, v) => acc + v, 0n);
    const def = absShares[j]! - rowSum;
    rowStarts.push(rCursor);
    rCursor += def;
    rowEnds.push(rCursor);
  }
  const colStarts: bigint[] = [];
  const colEnds: bigint[] = [];
  let cCursor = 0n;
  for (let i = 0; i < absPartyTotals.length; i++) {
    let colSum = 0n;
    for (let j = 0; j < absShares.length; j++) colSum += bases[j]![i]!;
    const def = absPartyTotals[i]! - colSum;
    colStarts.push(cCursor);
    cCursor += def;
    colEnds.push(cCursor);
  }
  return absShares.map((_, j) =>
    absPartyTotals.map((__, i) => {
      const overlapStart =
        rowStarts[j]! > colStarts[i]! ? rowStarts[j]! : colStarts[i]!;
      const overlapEnd = rowEnds[j]! < colEnds[i]! ? rowEnds[j]! : colEnds[i]!;
      const extra = overlapEnd > overlapStart ? overlapEnd - overlapStart : 0n;
      return (bases[j]![i]! + extra) * sign;
    }),
  );
};

/**
 * Apportion one Expense's complete set of shares across raw recorded parties
 * first, then (when `effectiveMembers` is non-empty) redistribute ONLY
 * Household's already-allocated share cells across active members while
 * preserving every non-household cell and every Household share total
 * identically. Mathematically identical to `expenseAllocationRelationWithAttribution`.
 */
export const apportionExpenseSharesForParties = <
  T extends { key: string; label: string; kind: string | null; weight: bigint },
>(
  shares: readonly bigint[],
  rawParties: readonly T[],
  effectiveMembers: readonly { key: string; label: string }[],
): {
  parties: Array<{ key: string; label: string; kind: string | null }>;
  parts: bigint[][];
} => {
  const rawParts = apportionSharesAcrossParties(
    shares,
    rawParties.map((party) => party.weight),
  );
  if (effectiveMembers.length === 0) {
    return {
      parties: rawParties.map((party) => ({
        key: party.key,
        label: party.label,
        kind: party.kind,
      })),
      parts: rawParts,
    };
  }
  const memberOnes = effectiveMembers.map(() => 1n);
  const merged = new Map<
    string,
    { key: string; label: string; kind: string | null; perShare: bigint[] }
  >();
  const addColumn = (
    key: string,
    label: string,
    kind: string | null,
    col: readonly bigint[],
  ) => {
    const existing = merged.get(key);
    if (existing) {
      for (let j = 0; j < shares.length; j++) {
        existing.perShare[j] = (existing.perShare[j] ?? 0n) + (col[j] ?? 0n);
      }
      return;
    }
    merged.set(key, { key, label, kind, perShare: [...col] });
  };

  rawParties.forEach((party, partyIndex) => {
    const col = shares.map((_, j) => rawParts[j]?.[partyIndex] ?? 0n);
    if (party.kind === ledgerPartyKind.enum.household) {
      const memberMatrix = apportionSharesAcrossParties(col, memberOnes);
      effectiveMembers.forEach((member, memberIndex) => {
        addColumn(
          member.key,
          member.label,
          ledgerPartyKind.enum.member,
          shares.map((_, j) => memberMatrix[j]?.[memberIndex] ?? 0n),
        );
      });
      return;
    }
    addColumn(party.key, party.label, party.kind, col);
  });

  const sorted = [...merged.values()].sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  return {
    parties: sorted.map(({ key, label, kind }) => ({ key, label, kind })),
    parts: shares.map((_, j) => sorted.map((p) => p.perShare[j] ?? 0n)),
  };
};

/**
 * Split one Expense's complete set of shares across its parties using
 * Proportional Floor + Residual Interval Overlap — mathematically identical
 * to `expenseAllocationRelationWithAttribution` in `plot/server/sources/expense.ts`:
 *   - Every share sums to its original `shares[j]` cents.
 *   - Every party sums to its exact whole-expense largest-remainder total.
 *   - Every cell preserves the expense sign (never manufactures opposite-sign cents).
 */
export const apportionSharesAcrossParties = (
  shares: readonly bigint[],
  weights: readonly bigint[],
): bigint[][] => {
  const total = shares.reduce((sum, cents) => sum + cents, 0n);
  const absTotal = total < 0n ? -total : total;
  const absPartyTotals = splitCents(absTotal, weights);
  return apportionSharesWithPartyTotals(shares, absPartyTotals);
};

const dollars = (cents: bigint) => Number(cents) / 100;

/** Rank by net flow, then label, keeping `limit`; the rest group as Other. */
const rankedKeys = (
  totals: ReadonlyMap<string, { label: string; cents: bigint }>,
  limit: number,
) =>
  new Set(
    [...totals.entries()]
      .sort(([, a], [, b]) =>
        a.cents === b.cents
          ? a.label.localeCompare(b.label)
          : a.cents > b.cents
            ? -1
            : 1,
      )
      .slice(0, limit)
      .map(([key]) => key),
  );

const addTotal = (
  totals: Map<string, { label: string; cents: bigint }>,
  key: string,
  label: string,
  cents: bigint,
) => {
  const current = totals.get(key);
  totals.set(key, { label, cents: (current?.cents ?? 0n) + cents });
};

/**
 * Funder → project bucket → root Spending Category, net per full path over
 * the Ledger's allocation shares. Each share splits across its Expense's
 * funders by the contribution ledger's funder cents, so a multi-funder
 * Expense follows the same weights as household positions.
 */
export async function expenseFlowSankey(
  db: Database,
  input: ExpenseFlowSankeyInput,
): Promise<ExpenseFlowSankeyOut> {
  const {
    attributionRole = "funder",
    attributionParties,
    effectiveHouseholdSplit = false,
    ...filters
  } = input;
  const read = await prepareExpenseDerivedRead(db, filters);
  const condition = read.scope
    ? expenseAllocationScopeConditionSql("allocation", read.scope)
    : undefined;
  // The complete joint allocation of each selected Expense, flagged by scope,
  // so funder cents apportion over every share before the filter drops any.
  const allocations = sql`(SELECT allocation.*, coalesce(${condition ?? sql`true`}, false) AS "inScope"
    FROM (${expenseDerivedReadSql("shares", { expenseIds: read.expenseIds, suggested: true })}) allocation) allocation`;
  const shareProject = alias(project, "flowShareProject");
  const { roots, root } = rootSpendingCategoryJoins;
  const shares = await unwrapDb(db)
    .select({
      expenseId: expense.id,
      projectKey: shareProject.shortcode,
      projectLabel: shareProject.name,
      categoryKey: rootSpendingCategoryKeySql,
      categoryLabel: rootSpendingCategoryLabelSql,
      inScope: sql<boolean>`allocation."inScope"`,
      cents: sql<string>`allocation."attributedCents"::bigint::text`,
      suggested: sql<boolean>`coalesce(allocation.suggested, false)`,
    })
    .from(expense)
    .innerJoin(allocations, sql`allocation."expenseId" = ${expense.id}`)
    .leftJoin(
      shareProject,
      and(
        sql`${shareProject.id} = allocation."projectId"`,
        notDeleted(shareProject),
      ),
    )
    .leftJoin(roots.table, roots.on)
    .leftJoin(root.table, root.on)
    .where(and(read.where, sql`allocation."attributedCents" IS NOT NULL`))
    .orderBy(
      expense.id,
      sql`coalesce(allocation."principalExpenseId"::text, '')`,
      sql`coalesce(allocation."projectId"::text, '')`,
      sql`coalesce(allocation."spendingCategoryId"::text, '')`,
      sql`coalesce(allocation."productCategoryId"::text, '')`,
      sql`coalesce(allocation."productCategoryRemainder", '')`,
      sql`coalesce(allocation."costType", '')`,
      sql`coalesce(allocation.trade, '')`,
      sql`allocation.basis`,
    );

  const sharesByExpense = new Map<
    (typeof shares)[number]["expenseId"],
    typeof shares
  >();
  for (const share of shares)
    sharesByExpense.set(share.expenseId, [
      ...(sharesByExpense.get(share.expenseId) ?? []),
      share,
    ]);
  const expenseIds = [...sharesByExpense.keys()];
  const unattributedSentinel =
    attributionRole === "beneficiary"
      ? "__unattributed_beneficiary__"
      : "__unattributed_funder__";
  const unattributedLabel =
    attributionRole === "beneficiary" ? "Unattributed" : "Unknown funder";

  const effectiveMembers: Array<{ key: string; label: string }> =
    effectiveHouseholdSplit && expenseIds.length > 0
      ? (
          await unwrapDb(db)
            .select({
              key: ledgerParty.shortcode,
              label: ledgerParty.name,
            })
            .from(ledgerParty)
            .where(
              and(
                eq(ledgerParty.kind, ledgerPartyKind.enum.member),
                notDeleted(ledgerParty),
              ),
            )
            .orderBy(asc(ledgerParty.shortcode))
        ).map((member) => ({ key: member.key, label: member.label }))
      : [];

  const fundersByExpense = new Map<string, Funder[]>();
  if (expenseIds.length > 0) {
    const scope = { expenseIds, includeFuture: true };
    const dirty = await checkDirtyExpenseContributions(db, scope);
    const weightsSql = buildExpenseContributionWeightsSql({
      role: attributionRole,
      scope,
      dirty,
      unattributedKey: unattributedSentinel,
      unattributedLabel,
    });
    const weightRows = await unwrapDb(db).execute<{
      expenseId: string;
      partyKey: string;
      partyLabel: string;
      partyKind: string | null;
      weight: string;
    }>(sql`
      SELECT
        w."expenseId"::text AS "expenseId",
        w."partyKey",
        w."partyLabel",
        w."partyKind",
        w.weight::text AS weight
      FROM (${weightsSql}) w
      ORDER BY w."expenseId", w."partyKey" ASC
    `);
    for (const row of weightRows.rows) {
      const weight = BigInt(row.weight);
      if (weight <= 0n) continue;
      const key =
        row.partyKey === unattributedSentinel ? UNKNOWN : row.partyKey;
      const list = fundersByExpense.get(row.expenseId) ?? [];
      list.push({ key, label: row.partyLabel, kind: row.partyKind, weight });
      fundersByExpense.set(row.expenseId, list);
    }
  }
  const unknownFunder: Funder = {
    key: UNKNOWN,
    label: unattributedLabel,
    kind: null,
    weight: 1n,
  };
  const selectedPartySet =
    attributionParties && attributionParties.length > 0
      ? new Set(attributionParties)
      : null;
  const partyAllowed = (key: string): boolean => {
    if (!selectedPartySet) return true;
    if (selectedPartySet.has(key)) return true;
    if (
      key === UNKNOWN &&
      (selectedPartySet.has("__unattributed_beneficiary__") ||
        selectedPartySet.has("__unattributed_funder__"))
    ) {
      return true;
    }
    return false;
  };

  // Apportion and filter by selected party FIRST so project & category ranking
  // reflects the selected party permutation rather than unrelated household rows.
  const rawEntries: Array<{
    funderKey: string;
    funderLabel: string;
    projectKey: string | null;
    projectLabel: string | null;
    categoryKey: string;
    categoryLabel: string;
    cents: bigint;
    suggested: boolean;
  }> = [];
  const projectTotals = new Map<string, { label: string; cents: bigint }>();
  const categoryTotals = new Map<string, { label: string; cents: bigint }>();
  // Shares arrive from SQL in the canonical tuple order matching
  // `expenseAllocationRelationWithAttribution` so Sankey and Plot pivots agree
  // on every share's cent assignment.
  for (const [expenseId, expenseShares] of sharesByExpense) {
    const funders = (fundersByExpense.get(expenseId) ?? []).filter(
      (funder) => funder.weight > 0n,
    );
    const rawSplit = funders.length > 0 ? funders : [unknownFunder];
    const shareCents = expenseShares.map((share) => BigInt(share.cents));
    const { parties: allocatedParties, parts } =
      apportionExpenseSharesForParties(shareCents, rawSplit, effectiveMembers);
    expenseShares.forEach((share, shareIndex) => {
      if (!share.inScope) return;
      allocatedParties.forEach((funderOf, funderIndex) => {
        if (funderOf.kind === "guest") return;
        if (!partyAllowed(funderOf.key)) return;
        const part = parts[shareIndex]?.[funderIndex] ?? 0n;
        if (part === 0n) return;
        rawEntries.push({
          funderKey: funderOf.key,
          funderLabel: funderOf.label,
          projectKey: share.projectKey,
          projectLabel: share.projectLabel,
          categoryKey: share.categoryKey,
          categoryLabel: share.categoryLabel,
          cents: part,
          suggested: share.suggested,
        });
        if (
          share.projectKey &&
          share.projectKey !== HOUSEHOLD_PROJECT_SHORTCODE
        )
          addTotal(
            projectTotals,
            share.projectKey,
            share.projectLabel ?? share.projectKey,
            part,
          );
        if (
          share.categoryKey !== UNCATEGORIZED_BUCKET &&
          share.categoryKey !== UNCLASSIFIED_BUCKET
        )
          addTotal(
            categoryTotals,
            share.categoryKey,
            share.categoryLabel,
            part,
          );
      });
    });
  }

  const keptProjects = rankedKeys(projectTotals, RANKED_BUCKETS);
  const keptCategories = rankedKeys(categoryTotals, RANKED_BUCKETS);

  const nodes = new Map<string, ExpenseFlowSankeyNode>();
  const node = (
    column: ExpenseFlowSankeyNode["column"],
    bucket: Bucket,
  ): string => {
    const id = `${column}:${bucket.id}`;
    if (!nodes.has(id))
      nodes.set(id, {
        id,
        column,
        label: bucket.label,
        emoji: null,
        filter: bucket.filter,
      });
    return id;
  };
  const projectBucket = (key: string | null, label: string | null): Bucket =>
    key === null
      ? {
          id: NONE,
          label: "No project",
          filter: { project: FILTER_NONE },
        }
      : key === HOUSEHOLD_PROJECT_SHORTCODE || keptProjects.has(key)
        ? {
            id: key,
            label: label ?? key,
            filter: { project: key, includeSubProjects: "false" },
          }
        : { id: OTHER, label: "Other projects", filter: null };
  const categoryBucket = (key: string, label: string): Bucket =>
    key === UNCATEGORIZED_BUCKET ||
    key === UNCLASSIFIED_BUCKET ||
    keptCategories.has(key)
      ? { id: key, label, filter: rootSpendingCategoryBucketFilter(key) }
      : { id: OTHER, label: "Other categories", filter: null };

  const paths = new Map<
    string,
    {
      funder: string;
      project: string;
      category: string;
      cents: bigint;
      suggestedCents?: bigint;
    }
  >();
  for (const entry of rawEntries) {
    const funder = node("funder", {
      id: entry.funderKey,
      label: entry.funderLabel,
      filter: null,
    });
    const projectNode = node(
      "project",
      projectBucket(entry.projectKey, entry.projectLabel),
    );
    const categoryNode = node(
      "spendingCategory",
      categoryBucket(entry.categoryKey, entry.categoryLabel),
    );
    const key = `${funder}\u0000${projectNode}\u0000${categoryNode}`;
    const path = paths.get(key) ?? {
      funder,
      project: projectNode,
      category: categoryNode,
      cents: 0n,
    };
    path.cents += entry.cents;
    if (entry.suggested)
      path.suggestedCents = (path.suggestedCents ?? 0n) + entry.cents;
    paths.set(key, path);
  }

  const linkCents = new Map<string, bigint>();
  const suggestedByCategory = new Map<string, bigint>();
  const addLink = (source: string, target: string, cents: bigint) => {
    const key = `${source}\u0000${target}`;
    linkCents.set(key, (linkCents.get(key) ?? 0n) + cents);
  };
  let net = 0n;
  let linked = 0n;
  const nonPositivePaths: ExpenseFlowSankeyOut["nonPositivePaths"] = [];
  for (const path of paths.values()) {
    net += path.cents;
    if (path.cents > 0n) {
      linked += path.cents;
      addLink(path.funder, path.project, path.cents);
      addLink(path.project, path.category, path.cents);
      if (path.suggestedCents !== undefined)
        suggestedByCategory.set(
          path.category,
          (suggestedByCategory.get(path.category) ?? 0n) + path.suggestedCents,
        );
    } else {
      nonPositivePaths.push({
        funder: path.funder,
        project: path.project,
        category: path.category,
        net: dollars(path.cents),
      });
    }
  }
  const links: ExpenseFlowSankeyLink[] = [...linkCents.entries()].map(
    ([key, cents]) => {
      const [source = "", target = ""] = key.split("\u0000");
      const from = nodes.get(source);
      const to = nodes.get(target);
      // The Ledger has no funder filter, so funder links open nothing (plan
      // §6); a grouped bucket has no single filter, so its links open nothing.
      const filter =
        from?.column === "funder" || from?.filter == null || to?.filter == null
          ? null
          : { ...from.filter, ...to.filter };
      return { source, target, value: dollars(cents), filter };
    },
  );
  nonPositivePaths.sort((a, b) => a.net - b.net);
  const bucketCodes = (column: ExpenseFlowSankeyNode["column"]) =>
    [...nodes.values()]
      .filter((entry) => entry.column === column)
      .map((entry) => entry.id.slice(column.length + 1));
  const [projectEmoji, categoryEmoji] = await Promise.all([
    recordEmojiByCode(db, "project", bucketCodes("project")),
    recordEmojiByCode(db, "spendingCategory", bucketCodes("spendingCategory")),
  ]);
  const emojiOf = (entry: ExpenseFlowSankeyNode) => {
    const code = entry.id.slice(entry.column.length + 1);
    if (entry.column === "project") return projectEmoji.get(code) ?? null;
    if (entry.column === "spendingCategory")
      return categoryEmoji.get(code) ?? null;
    return null;
  };
  return {
    nodes: [...nodes.values()].map((entry) => {
      const suggested = suggestedByCategory.get(entry.id);
      return {
        ...entry,
        emoji: emojiOf(entry),
        ...(suggested !== undefined && { suggestedNet: dollars(suggested) }),
      };
    }),
    links,
    nonPositivePaths,
    totals: {
      net: dollars(net),
      linked: dollars(linked),
      nonPositive: dollars(net - linked),
    },
  };
}
