import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalMeasures,
  BackgroundGoalSource,
  BackgroundRecentEvent,
} from "@cubby/schemas/background-overview";

import { formatCount } from "~/lib/number-format";
import type { SortState } from "~/ui/primitives/sortable-head";

export type GoalTableKind = BackgroundGoalMeasures["kind"];

export type SortMailColumn = "member" | "sorted" | "waiting" | "donePct";
export type ImportMailColumn =
  | "account"
  | "waiting"
  | "triedNoOrder"
  | "failed"
  | "lastImport";
export type ItemizeColumn = "account" | "itemized" | "missing" | "status";
export type ChargesColumn = "merchant" | "charges" | "total";
export type ResearchColumn = "account" | "researched" | "left" | "failed";

export type GoalTableSortColumn =
  | SortMailColumn
  | ImportMailColumn
  | ItemizeColumn
  | ChargesColumn
  | ResearchColumn;

export const DEFAULT_VISIBLE_TABLE_ROWS = 10;

export const DEFAULT_SORT_BY_KIND: Record<
  GoalTableKind,
  SortState<GoalTableSortColumn>
> = {
  sort_mail: { key: "waiting", direction: "desc" },
  import_mail: { key: "waiting", direction: "desc" },
  itemize: { key: "missing", direction: "desc" },
  charges: { key: "total", direction: "desc" },
  research: { key: "left", direction: "desc" },
};

const TEXT_SORT_COLUMNS = new Set<GoalTableSortColumn>([
  "member",
  "account",
  "merchant",
]);

/** Next sort state when clicking a column header. */
export function nextSortState<Key extends GoalTableSortColumn>(
  current: SortState<Key>,
  column: Key,
): SortState<Key> {
  if (current.key === column) {
    return {
      key: column,
      direction: current.direction === "desc" ? "asc" : "desc",
    };
  }
  return {
    key: column,
    direction: TEXT_SORT_COLUMNS.has(column) ? "asc" : "desc",
  };
}

/** True when a goal's rows are its member sources in a single `sort_mail` table. */
export function isSortMailGoal(goal: BackgroundGoalEntry): boolean {
  return (
    goal.sources.length > 0 &&
    goal.sources.every((source) => source.measures?.kind === "sort_mail")
  );
}

/** Measure kind shared by a source's account rows, or null when unmeasured. */
export function sourceAccountsTableKind(
  source: BackgroundGoalSource,
): Exclude<GoalTableKind, "sort_mail"> | null {
  for (const account of source.accounts) {
    if (account.measures && account.measures.kind !== "sort_mail") {
      return account.measures.kind;
    }
  }
  return null;
}

/**
 * Whether a goal needs a household member right now.
 * Uses only structured fields (`state` and `blocker.actor`), never display text.
 * Deliberately off goals, automatic provider retries, and quiet hours are excluded.
 */
export function isNeedsYouGoal(goal: BackgroundGoalEntry): boolean {
  if (goal.state === "off") return false;
  if (goal.blocker?.actor !== "member") return false;
  return true;
}

export function rowNoun(kind: GoalTableKind | null, count: number): string {
  const singular = count === 1;
  if (kind === "sort_mail") return singular ? "member" : "members";
  if (kind === "charges") return singular ? "merchant" : "merchants";
  return singular ? "account" : "accounts";
}

/**
 * Strip the trailing source suffix from `"Member · Saved mail"` so member pills
 * display the member's name rather than repeating the section title.
 */
export function splitSourceLabel(label: string): {
  lead: string;
  rest: string | null;
} {
  const separator = label.indexOf(" · ");
  if (separator < 0) return { lead: label, rest: null };
  return {
    lead: label.slice(0, separator),
    rest: label.slice(separator + 3) || null,
  };
}

/**
 * Compare two nullable numbers or strings with nulls always sorted last
 * regardless of direction.
 */
export function compareNullable(
  a: number | string | null | undefined,
  b: number | string | null | undefined,
  direction: "asc" | "desc",
): number {
  const aNull = a == null || (typeof a === "number" && Number.isNaN(a));
  const bNull = b == null || (typeof b === "number" && Number.isNaN(b));
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  const cmp =
    typeof a === "string" && typeof b === "string"
      ? a.localeCompare(b, "en-US", { sensitivity: "base" })
      : Number(a) - Number(b);
  return direction === "asc" ? cmp : -cmp;
}

/** Stable sort preserving original input order when keys tie. */
export function stableSort<T>(
  rows: readonly T[],
  compare: (a: T, b: T) => number,
): T[] {
  return rows
    .map((item, index) => ({ item, index }))
    .sort((a, b) => compare(a.item, b.item) || a.index - b.index)
    .map((entry) => entry.item);
}

/** Rank row states that add meaningful information in the itemize Status column. */
export function itemizeStatusRank(
  account: BackgroundGoalAccount,
): number | null {
  switch (account.state) {
    case "failed":
      return 3;
    case "running":
      return 2;
    case "paused":
      return 1;
    default:
      return null;
  }
}

/** Whether an account's status adds information beyond the table's numeric columns. */
export function hasActionableRowStatus(
  account: BackgroundGoalAccount,
): boolean {
  return (
    account.state === "running" ||
    account.state === "failed" ||
    account.state === "paused"
  );
}

export function sortSortMailRows(
  sources: readonly BackgroundGoalSource[],
  sort: SortState<SortMailColumn>,
): BackgroundGoalSource[] {
  return stableSort(sources, (a, b) => {
    const ma = a.measures?.kind === "sort_mail" ? a.measures : null;
    const mb = b.measures?.kind === "sort_mail" ? b.measures : null;
    switch (sort.key) {
      case "member":
        return compareNullable(
          splitSourceLabel(a.label).lead,
          splitSourceLabel(b.label).lead,
          sort.direction,
        );
      case "sorted":
        return compareNullable(ma?.sorted, mb?.sorted, sort.direction);
      case "waiting":
        return compareNullable(ma?.waiting, mb?.waiting, sort.direction);
      case "donePct": {
        const pa = ma && ma.total > 0 ? ma.sorted / ma.total : null;
        const pb = mb && mb.total > 0 ? mb.sorted / mb.total : null;
        return compareNullable(pa, pb, sort.direction);
      }
    }
  });
}

export function sortImportMailRows(
  accounts: readonly BackgroundGoalAccount[],
  sort: SortState<ImportMailColumn>,
): BackgroundGoalAccount[] {
  return stableSort(accounts, (a, b) => {
    const ma = a.measures?.kind === "import_mail" ? a.measures : null;
    const mb = b.measures?.kind === "import_mail" ? b.measures : null;
    switch (sort.key) {
      case "account":
        return compareNullable(a.label, b.label, sort.direction);
      case "waiting":
        return (
          compareNullable(ma?.waiting, mb?.waiting, sort.direction) ||
          compareNullable(ma?.triedNoOrder, mb?.triedNoOrder, sort.direction)
        );
      case "triedNoOrder":
        return compareNullable(
          ma?.triedNoOrder,
          mb?.triedNoOrder,
          sort.direction,
        );
      case "failed":
        return compareNullable(ma?.failed, mb?.failed, sort.direction);
      case "lastImport": {
        const ta = ma?.lastImportAt ? Date.parse(ma.lastImportAt) : null;
        const tb = mb?.lastImportAt ? Date.parse(mb.lastImportAt) : null;
        return compareNullable(ta, tb, sort.direction);
      }
    }
  });
}

export function sortItemizeRows(
  accounts: readonly BackgroundGoalAccount[],
  sort: SortState<ItemizeColumn>,
): BackgroundGoalAccount[] {
  return stableSort(accounts, (a, b) => {
    const ma = a.measures?.kind === "itemize" ? a.measures : null;
    const mb = b.measures?.kind === "itemize" ? b.measures : null;
    switch (sort.key) {
      case "account":
        return compareNullable(a.label, b.label, sort.direction);
      case "itemized":
        return compareNullable(ma?.itemized, mb?.itemized, sort.direction);
      case "missing":
        return compareNullable(ma?.missing, mb?.missing, sort.direction);
      case "status":
        return compareNullable(
          itemizeStatusRank(a),
          itemizeStatusRank(b),
          sort.direction,
        );
    }
  });
}

export function sortChargesRows(
  accounts: readonly BackgroundGoalAccount[],
  sort: SortState<ChargesColumn>,
): BackgroundGoalAccount[] {
  return stableSort(accounts, (a, b) => {
    const ma = a.measures?.kind === "charges" ? a.measures : null;
    const mb = b.measures?.kind === "charges" ? b.measures : null;
    switch (sort.key) {
      case "merchant":
        return compareNullable(a.label, b.label, sort.direction);
      case "charges":
        return compareNullable(ma?.charges, mb?.charges, sort.direction);
      case "total":
        return compareNullable(ma?.totalCents, mb?.totalCents, sort.direction);
    }
  });
}

export function sortResearchRows(
  accounts: readonly BackgroundGoalAccount[],
  sort: SortState<ResearchColumn>,
): BackgroundGoalAccount[] {
  return stableSort(accounts, (a, b) => {
    const ma = a.measures?.kind === "research" ? a.measures : null;
    const mb = b.measures?.kind === "research" ? b.measures : null;
    switch (sort.key) {
      case "account":
        return compareNullable(a.label, b.label, sort.direction);
      case "researched":
        return compareNullable(ma?.researched, mb?.researched, sort.direction);
      case "left":
        return compareNullable(ma?.left, mb?.left, sort.direction);
      case "failed":
        return compareNullable(ma?.failed, mb?.failed, sort.direction);
    }
  });
}

/**
 * Quiet footnote line under a table when records appear in multiple rows, in
 * no row, or cannot be imported. `extraRowCount` is intentionally never shown.
 */
export function buildTableFootnote(
  overlap: BackgroundGoalSource["overlap"],
  notImportableSum: number,
): string | null {
  const parts: string[] = [];
  if (overlap && overlap.inSeveralRows > 0) {
    parts.push(
      `${formatCount(overlap.inSeveralRows)} counted in more than one account`,
    );
  }
  if (overlap && overlap.inNoRow > 0) {
    parts.push(`${formatCount(overlap.inNoRow)} not tied to an account`);
  }
  if (notImportableSum > 0) {
    parts.push(`${formatCount(notImportableSum)} can't be imported`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Newest recent event matching a goal, or null when none is in the feed. */
export function latestEventForGoal(
  events: readonly BackgroundRecentEvent[],
  goalId: BackgroundGoalEntry["id"],
): BackgroundRecentEvent | null {
  let latest: BackgroundRecentEvent | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (event.goalId !== goalId) continue;
    const ms = Date.parse(event.at);
    if (!latest || (Number.isFinite(ms) && ms > latestMs)) {
      latest = event;
      latestMs = Number.isFinite(ms) ? ms : latestMs;
    }
  }
  return latest;
}
