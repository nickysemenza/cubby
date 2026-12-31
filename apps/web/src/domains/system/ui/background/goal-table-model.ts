import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalMeasures,
  BackgroundGoalSource,
  BackgroundRecentEvent,
  StuckWorkItem,
} from "@cubby/schemas/background-overview";

import { formatCount } from "~/lib/number-format";
import type { SortState } from "~/ui/primitives/sortable-head";

export type GoalTableKind = BackgroundGoalMeasures["kind"];

export const DEFAULT_VISIBLE_TABLE_ROWS = 10;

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
 * Deliberately off goals, automatic provider retries, and quiet hours are excluded.
 */
export function isNeedsYouGoal(
  goal: BackgroundGoalEntry,
  stuckItems: readonly StuckWorkItem[],
): boolean {
  return (
    goal.state !== "off" &&
    (goal.blocker?.actor === "member" ||
      stuckItems.some(
        (item) =>
          item.goalId === goal.id &&
          item.controlledByViewer &&
          item.needsMemberAction,
      ))
  );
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

/** Nulls sort last in either direction. */
function compareNullable(
  a: number | string | null,
  b: number | string | null,
  direction: "asc" | "desc",
): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  const cmp =
    typeof a === "string" && typeof b === "string"
      ? a.localeCompare(b, "en-US", { sensitivity: "base" })
      : Number(a) - Number(b);
  return direction === "asc" ? cmp : -cmp;
}

/** One row of a goal's table: an account or merchant, or a member's whole source. */
export type GoalTableRow = {
  key: string;
  label: string;
  source: BackgroundGoalSource;
  account: BackgroundGoalAccount | null;
  measures: BackgroundGoalMeasures | null;
};

export type GoalTableColumn = {
  id: string;
  label: string;
  format:
    | "name"
    | "count"
    | "failures"
    | "charges"
    | "money"
    | "percent"
    | "lastImport"
    | "status";
  value: (row: GoalTableRow) => number | string | null;
};

const measure =
  <Kind extends GoalTableKind>(
    kind: Kind,
    read: (
      measures: Extract<BackgroundGoalMeasures, { kind: Kind }>,
    ) => number | null,
  ) =>
  ({ measures }: GoalTableRow) =>
    measures?.kind === kind
      ? read(measures as Extract<BackgroundGoalMeasures, { kind: Kind }>)
      : null;

const nameColumn = (label: string): GoalTableColumn => ({
  id: "name",
  label,
  format: "name",
  value: (row) => row.label,
});

/** Row states worth a word beside the numbers, most urgent last. */
const STATUS_RANK: Partial<Record<BackgroundGoalAccount["state"], number>> = {
  paused: 1,
  running: 2,
  failed: 3,
};

/** Every goal table's columns, its first sort, and the sort that breaks ties. */
export const GOAL_TABLES: Record<
  GoalTableKind,
  { sortBy: string; tieBreak?: string; columns: readonly GoalTableColumn[] }
> = {
  sort_mail: {
    sortBy: "waiting",
    columns: [
      nameColumn("Member"),
      {
        id: "sorted",
        label: "Sorted",
        format: "count",
        value: measure("sort_mail", (m) => m.sorted),
      },
      {
        id: "waiting",
        label: "Left to sort",
        format: "count",
        value: measure("sort_mail", (m) => m.waiting),
      },
      {
        id: "done",
        label: "Done %",
        format: "percent",
        value: measure("sort_mail", (m) =>
          m.total > 0 ? m.sorted / m.total : null,
        ),
      },
    ],
  },
  import_mail: {
    sortBy: "waiting",
    tieBreak: "tried",
    columns: [
      nameColumn("Account"),
      {
        id: "waiting",
        label: "Waiting",
        format: "count",
        value: measure("import_mail", (m) => m.waiting),
      },
      {
        id: "tried",
        label: "Tried, no order",
        format: "count",
        value: measure("import_mail", (m) => m.triedNoOrder),
      },
      {
        id: "failed",
        label: "Failed",
        format: "failures",
        value: measure("import_mail", (m) => m.failed),
      },
      {
        id: "lastImport",
        label: "Last import",
        format: "lastImport",
        value: measure("import_mail", (m) =>
          m.lastImportAt ? Date.parse(m.lastImportAt) : null,
        ),
      },
    ],
  },
  itemize: {
    sortBy: "missing",
    columns: [
      nameColumn("Account"),
      {
        id: "itemized",
        label: "Itemized",
        format: "count",
        value: measure("itemize", (m) => m.itemized),
      },
      {
        id: "missing",
        label: "Missing items",
        format: "count",
        value: measure("itemize", (m) => m.missing),
      },
      {
        id: "status",
        label: "Status",
        format: "status",
        value: ({ account }) =>
          account ? (STATUS_RANK[account.state] ?? null) : null,
      },
    ],
  },
  charges: {
    sortBy: "total",
    columns: [
      nameColumn("Merchant"),
      {
        id: "charges",
        label: "Charges",
        format: "charges",
        value: measure("charges", (m) => m.charges),
      },
      {
        id: "total",
        label: "Total",
        format: "money",
        value: measure("charges", (m) => m.totalCents),
      },
    ],
  },
  research: {
    sortBy: "left",
    columns: [
      nameColumn("Account"),
      {
        id: "researched",
        label: "Researched",
        format: "count",
        value: measure("research", (m) => m.researched),
      },
      {
        id: "left",
        label: "Left",
        format: "count",
        value: measure("research", (m) => m.left),
      },
      {
        id: "failed",
        label: "Failed",
        format: "failures",
        value: measure("research", (m) => m.failed),
      },
    ],
  },
};

export const defaultGoalTableSort = (
  kind: GoalTableKind,
): SortState<string> => ({ key: GOAL_TABLES[kind].sortBy, direction: "desc" });

/** The same column flips direction; a new one starts A to Z for names, else highest first. */
export const nextGoalTableSort = (
  current: SortState<string>,
  column: string,
): SortState<string> => ({
  key: column,
  direction:
    current.key === column
      ? current.direction === "desc"
        ? "asc"
        : "desc"
      : column === "name"
        ? "asc"
        : "desc",
});

export function sortGoalTableRows(
  rows: readonly GoalTableRow[],
  kind: GoalTableKind,
  sort: SortState<string>,
): GoalTableRow[] {
  const { columns, tieBreak } = GOAL_TABLES[kind];
  const by = (id: string | undefined) => (a: GoalTableRow, b: GoalTableRow) => {
    const column = columns.find((candidate) => candidate.id === id);
    return column
      ? compareNullable(column.value(a), column.value(b), sort.direction)
      : 0;
  };
  return rows.toSorted((a, b) => by(sort.key)(a, b) || by(tieBreak)(a, b));
}

/** One merchant can appear once per bank spelling and member, so neither alone is a key. */
export const accountRows = (
  source: BackgroundGoalSource,
  accounts: readonly BackgroundGoalAccount[],
): GoalTableRow[] =>
  accounts.map((account) => ({
    key:
      account.vendorAccountId ??
      JSON.stringify([
        account.memberShortcode,
        account.measures?.kind === "charges"
          ? account.measures.merchant
          : account.label,
      ]),
    label: account.label,
    source,
    account,
    measures: account.measures,
  }));

export const memberRows = (
  sources: readonly BackgroundGoalSource[],
): GoalTableRow[] =>
  sources.map((source) => ({
    key: source.id,
    label: splitSourceLabel(source.label).lead,
    source,
    account: null,
    measures: source.measures,
  }));

/**
 * Quiet footnote line under a table when records appear in multiple rows, in
 * no row, or cannot be imported. `extraRowCount` is intentionally never shown.
 */
export function buildTableFootnote({
  overlap,
  measures,
}: Pick<BackgroundGoalSource, "overlap" | "measures">): string | null {
  // The source's own total: summing rows would count a shared email twice.
  const notImportable =
    measures?.kind === "import_mail" ? measures.notImportable : 0;
  const parts: string[] = [];
  if (overlap && overlap.inSeveralRows > 0) {
    parts.push(
      `${formatCount(overlap.inSeveralRows)} counted in more than one account`,
    );
  }
  if (overlap && overlap.inNoRow > 0) {
    parts.push(`${formatCount(overlap.inNoRow)} not tied to an account`);
  }
  if (notImportable > 0) {
    parts.push(`${formatCount(notImportable)} can't be imported`);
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
