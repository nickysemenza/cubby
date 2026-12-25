/**
 * Project tree and own/subtree rollup policy. Canonical batch computation and
 * authoritative financial scopes use live grouped inputs. Ordinary list,
 * detail and attention consumers hydrate the published typed rollups through
 * loadStoredProjectRollups; missing inputs remain unavailable.
 *
 * Build the parent/children map once, reuse the grouped folds and never issue
 * one query per Project. loadProjectSubtreeRollups remains the live policy for
 * consumers whose financial scope cannot be replaced by a cached portfolio.
 */
import type { LedgerPartyId, ProjectId } from "@cubby/schemas/identifiers";
import {
  MAX_PROJECT_TREE_DEPTH,
  type ProjectDateWindow,
  type ProjectStatus,
} from "@cubby/schemas/project";
import {
  HOUSEHOLD_PROJECT_SHORTCODE,
  type ProjectEstimateMode,
} from "@cubby/schemas/project-fields";
import { projectRollupResult } from "@cubby/schemas/project-output-fields";
import { cents, dollars } from "@cubby/schemas/values/money";
import type { RawProjectOut } from "@cubby/schemas/work-raw-read";
import { and, asc, eq, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  effectiveSourceSql,
  inheritedSourceSql,
} from "~/server/db/computed/effective-field";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, project } from "~/server/db/schema";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";

import {
  projectContentDates,
  projectRollupsAndContentDates,
} from "./analytics";
import { projectEstimateCoverage } from "./budget";
import {
  EMPTY_PROJECT_CONTENT_DATES,
  EMPTY_PROJECT_OWN_ROLLUP,
  maxPlainDate,
  minPlainDate,
  type ProjectContentDates,
  type ProjectOwnRollup,
  type ProjectSubtreeRollup,
} from "./helpers";

export type ProjectParentRow = {
  id: ProjectId;
  /** Public id — whole-tree consumers build links (attention items) from it. */
  shortcode: string;
  name: string;
  parentProjectId: ProjectId | null;
  costEstimate: number | null;
  costEstimateUpper: number | null;
  estimateMode: ProjectEstimateMode;
  /** Manual overrides on the derived window — see `aggregateSubtreeDates`. */
  startDate: string | null;
  endDate: string | null;
  /**
   * Carried so whole-tree consumers can tell finished work from live work
   * without a second query — `computeAttentionItems`' `missing_budget` rule
   * needs it (asking for a budget estimate on a `done` project is meaningless).
   */
  status: ProjectStatus;
  /** Completion-year fallback when the folded effective end is null. */
  updatedAt: Date;
  assigneeId: LedgerPartyId | null;
  assigneeMode: "inherit" | "explicit";
  assigneeShortcode: string | null;
  assigneeName: string | null;
  locations: string[];
  locationsMode: "inherit" | "explicit";
  defaultTrade: RawProjectOut["defaultTrade"];
  /**
   * The project whose own decision each inherited setting reads
   * (`resolution.inherit`), and the one it would fall back to without its
   * own; null when nothing decides.
   */
  sources: Record<
    "assigneeId" | "locations" | "defaultTrade",
    { effective: ProjectId | null; withoutOwn: ProjectId | null }
  >;
};

const inheritedSources = () => {
  const of = (field: "assigneeId" | "locations" | "defaultTrade") =>
    sql`json_build_object('effective', ${effectiveSourceSql("project", field)}->>'id', 'withoutOwn', ${inheritedSourceSql("project", field)}->>'id')`;
  return sql<ProjectParentRow["sources"]>`json_build_object(
    'assigneeId', ${of("assigneeId")},
    'locations', ${of("locations")},
    'defaultTrade', ${of("defaultTrade")})`;
};

/**
 * All live projects' `{id, name, parentProjectId}` — the single query every
 * subtree/ancestor computation in this module is built on top of.
 */
async function allProjectParentRows(db: Database): Promise<ProjectParentRow[]> {
  return getDb(db)
    .select({
      id: project.id,
      shortcode: project.shortcode,
      name: project.name,
      parentProjectId: project.parentProjectId,
      costEstimate: project.costEstimate,
      costEstimateUpper: project.costEstimateUpper,
      estimateMode: project.estimateMode,
      startDate: project.startDate,
      endDate: project.endDate,
      status: project.status,
      updatedAt: project.updatedAt,
      assigneeId: project.assigneeId,
      assigneeMode: project.assigneeMode,
      assigneeShortcode: ledgerParty.shortcode,
      assigneeName: ledgerParty.name,
      locations: project.locations,
      locationsMode: project.locationsMode,
      defaultTrade: project.defaultTrade,
      sources: inheritedSources(),
    })
    .from(project)
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, project.assigneeId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .where(notDeleted(project))
    .orderBy(asc(project.name));
}

/** parentId -> direct child ids, built from a set of `{id, parentProjectId}` rows. */
function buildChildrenMap(
  rows: ReadonlyArray<Pick<ProjectParentRow, "id" | "parentProjectId">>,
): Map<ProjectId, ProjectId[]> {
  const map = new Map<ProjectId, ProjectId[]>();
  for (const row of rows) {
    if (!row.parentProjectId) continue;
    const arr = map.get(row.parentProjectId);
    if (arr) {
      arr.push(row.id);
    } else {
      map.set(row.parentProjectId, [row.id]);
    }
  }
  return map;
}

/**
 * The selected live projects and all their live descendants, expanded in
 * SQL (`hierarchyDescendantsSql`, the list filter's expansion), for a caller
 * that needs only the ids and not the loaded tree.
 */
export async function loadProjectSubtreeIds(
  db: Database,
  ids: readonly ProjectId[],
): Promise<ProjectId[]> {
  if (ids.length === 0) return [];
  const rows = await getDb(db)
    .select({ id: project.id })
    .from(project)
    .where(sql`${project.id} IN ${hierarchyDescendantsSql("project", ids)}`);
  return rows.map((row) => row.id);
}

/**
 * Every descendant id under `rootId` (excludes `rootId` itself) — BFS over
 * an already-loaded children map, depth-capped and cycle-guarded via a
 * visited set. Callers that read the loaded tree for more than the ids use
 * it; one that needs only the ids reads {@link loadProjectSubtreeIds}.
 */
export function collectDescendantIds(
  childrenByParent: Map<ProjectId, ProjectId[]>,
  rootId: ProjectId,
): ProjectId[] {
  const out: ProjectId[] = [];
  const visited = new Set<ProjectId>([rootId]);
  const queue: Array<{ id: ProjectId; depth: number }> = [
    { id: rootId, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    if (current.depth >= MAX_PROJECT_TREE_DEPTH) continue;
    for (const childId of childrenByParent.get(current.id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      out.push(childId);
      queue.push({ id: childId, depth: current.depth + 1 });
    }
  }
  return out;
}

/**
 * Post-order subtree accumulation over a set of `{id, parentProjectId}`
 * rows: `subtree(node) = own(node) + Σ subtree(child)`, `projectCount(node)
 * = Σ (1 + projectCount(child))` — so a leaf's subtree always equals its own
 * rollup with `projectCount` 0.
 *
 * Pure and memoized (each id's subtree computed once regardless of how many
 * ancestors read it), depth-capped like `collectDescendantIds`. `ownRollups`
 * only needs to cover the ids the caller actually fetched (typically a
 * page's projects + their descendants) — ids outside that set fall back to a
 * zero rollup, which is harmless since callers only
 * read the map entries for ids whose full descendant set was included in the
 * `ownRollups` fetch.
 */
function aggregateSubtreeRollups(
  tree: Pick<ProjectTree, "rowsById" | "childrenByParent">,
  ownRollups: Map<ProjectId, ProjectOwnRollup>,
): Map<ProjectId, ProjectSubtreeRollup> {
  type Accumulated = Omit<ProjectSubtreeRollup, "costEstimate">;
  // Money accumulates in whole cents so deep trees cannot drift.
  const memo = new Map<ProjectId, Accumulated>();

  function computeFor(id: ProjectId, depth: number): Accumulated {
    const cached = memo.get(id);
    if (cached) return cached;

    const own = ownRollups.get(id) ?? EMPTY_PROJECT_OWN_ROLLUP;
    const result: Accumulated = {
      spent: cents(own.spent),
      actualSpent: cents(own.actualSpent),
      committedSpent: cents(own.committedSpent),
      credits: cents(own.credits),
      expenseCount: own.expenseCount,
      taskCount: own.taskCount,
      doneTaskCount: own.doneTaskCount,
      projectCount: 0,
    };

    if (depth < MAX_PROJECT_TREE_DEPTH) {
      for (const childId of tree.childrenByParent.get(id) ?? []) {
        const child = computeFor(childId, depth + 1);
        result.spent += child.spent;
        result.actualSpent += child.actualSpent;
        result.committedSpent += child.committedSpent;
        result.credits += child.credits;
        result.expenseCount += child.expenseCount;
        result.taskCount += child.taskCount;
        result.doneTaskCount += child.doneTaskCount;
        result.projectCount += 1 + child.projectCount;
      }
    }
    memo.set(id, result);
    return result;
  }

  const out = new Map<ProjectId, ProjectSubtreeRollup>();
  for (const id of tree.rowsById.keys()) {
    const subtree = computeFor(id, 0);
    out.set(id, {
      ...subtree,
      spent: dollars(subtree.spent),
      actualSpent: dollars(subtree.actualSpent),
      committedSpent: dollars(subtree.committedSpent),
      credits: dollars(subtree.credits),
      // Nullable end-to-end: an unestimated subtree is never a misleading $0.
      costEstimate: projectEstimateCoverage(tree, id).estimate,
    });
  }
  return out;
}

/**
 * Post-order date fold, the mirror of {@link aggregateSubtreeRollups}:
 *
 *   derived(node)   = content(node) ∪ effective(child) for every live child
 *   effective(node) = the node's explicit `startDate`/`endDate` override when
 *                     set, else derived(node) — resolved per side, so an
 *                     explicit start can pair with a derived end
 *
 * Children contribute their **effective** window, not their content: an
 * override on a sub-project is a statement about that sub-project's real span,
 * so it must propagate up rather than being bypassed by the raw task dates
 * underneath it.
 *
 * A node's own override deliberately does NOT widen to cover its descendants —
 * a too-narrow override stays visible as-is and is reported by the
 * `date_window_drift` attention rule instead. Silently widening it would erase
 * the only signal that the stored value is stale.
 *
 * Memoized and depth-capped exactly like the rollup fold, so a corrupt cyclic
 * parent chain terminates at `MAX_PROJECT_TREE_DEPTH` rather than recursing
 * forever. `ownDates` need only cover the ids the caller fetched; anything
 * outside it folds as "no content", which is harmless for the same reason it is
 * there — callers only read ids whose full descendant set was loaded.
 */
export function aggregateSubtreeDates(
  projects: ReadonlyArray<
    Pick<ProjectParentRow, "id" | "parentProjectId" | "startDate" | "endDate">
  >,
  ownDates: Map<ProjectId, ProjectContentDates>,
): Map<ProjectId, ProjectDateWindow> {
  const childrenByParent = buildChildrenMap(projects);
  const rowById = new Map(projects.map((p) => [p.id, p]));
  const memo = new Map<ProjectId, ProjectDateWindow>();

  function computeFor(id: ProjectId, depth: number): ProjectDateWindow {
    const cached = memo.get(id);
    if (cached) return cached;

    const own = ownDates.get(id) ?? EMPTY_PROJECT_CONTENT_DATES;
    let derivedStart = own.contentStart;
    let derivedEnd = own.contentEnd;

    if (depth < MAX_PROJECT_TREE_DEPTH) {
      for (const childId of childrenByParent.get(id) ?? []) {
        const child = computeFor(childId, depth + 1);
        derivedStart = minPlainDate(derivedStart, child.effectiveStart);
        derivedEnd = maxPlainDate(derivedEnd, child.effectiveEnd);
      }
    }

    const row = rowById.get(id);
    const explicitStart = row?.startDate ?? null;
    const explicitEnd = row?.endDate ?? null;
    const effectiveStart = explicitStart ?? derivedStart;
    const effectiveEnd = explicitEnd ?? derivedEnd;

    const result: ProjectDateWindow = {
      derivedStart,
      derivedEnd,
      effectiveStart,
      effectiveEnd,
      startSource:
        explicitStart != null
          ? "explicit"
          : derivedStart != null
            ? "derived"
            : "none",
      endSource:
        explicitEnd != null
          ? "explicit"
          : derivedEnd != null
            ? "derived"
            : "none",
    };
    memo.set(id, result);
    return result;
  }

  const out = new Map<ProjectId, ProjectDateWindow>();
  for (const p of projects) {
    out.set(p.id, computeFor(p.id, 0));
  }
  return out;
}

/** The whole live project tree in the three shapes callers read it in. */
export type ProjectTree = {
  allRows: ProjectParentRow[];
  rowsById: ReadonlyMap<ProjectId, ProjectParentRow>;
  rowsByShortcode: ReadonlyMap<string, ProjectParentRow>;
  childrenByParent: Map<ProjectId, ProjectId[]>;
  nameById: Map<ProjectId, string>;
  shortcodeById: Map<ProjectId, string>;
};

/**
 * {@link ProjectTree} plus the OWN and SUBTREE rollups for the loaded ids, and
 * the folded date window ({@link aggregateSubtreeDates}) for every project in
 * the tree.
 */
export type ProjectSubtreeRollups = ProjectTree & {
  ownRollups: Map<ProjectId, ProjectOwnRollup>;
  /** Own live task/expense dates, before descendant folds or manual overrides. */
  ownContentDates: Map<ProjectId, ProjectContentDates>;
  subtreeRollups: Map<ProjectId, ProjectSubtreeRollup>;
  dateWindows: Map<ProjectId, ProjectDateWindow>;
};

/** The live load also names each project's unpriced Expenses. */
export type LiveProjectSubtreeRollups = ProjectSubtreeRollups & {
  unpricedExpenseIds: ReadonlyMap<ProjectId, readonly string[]>;
};

/** Distinct unpriced Expenses over these projects: a shared line counts once. */
export const countUnpricedExpenses = (
  load: Pick<LiveProjectSubtreeRollups, "unpricedExpenseIds">,
  projectIds: readonly ProjectId[],
): number =>
  new Set(projectIds.flatMap((id) => load.unpricedExpenseIds.get(id) ?? []))
    .size;

/** The existing History definition, centralized for every server read. */
export function projectCompletionYear(
  row: Pick<ProjectParentRow, "updatedAt">,
  window: ProjectDateWindow,
): string {
  return (window.effectiveEnd ?? householdLocalDate(row.updatedAt)).slice(0, 4);
}

/**
 * Step 1 of the pipeline on its own — one query, no rollups. Only for the
 * caller that needs the tree *before* it knows its ids: the project list resolves
 * `includeSubProjects` into its WHERE clause, so it can't hand the ids to
 * {@link loadProjectSubtreeRollups} until the tree is already in hand. Pass
 * the result back in as that function's `tree` argument — never re-fetch.
 */
export async function loadProjectTree(db: Database): Promise<ProjectTree> {
  const allRows = await allProjectParentRows(db);
  return {
    allRows,
    rowsById: new Map(allRows.map((row) => [row.id, row])),
    rowsByShortcode: new Map(allRows.map((row) => [row.shortcode, row])),
    childrenByParent: buildChildrenMap(allRows),
    nameById: new Map(allRows.map((r) => [r.id, r.name])),
    shortcodeById: new Map(allRows.map((r) => [r.id, r.shortcode])),
  };
}

/** Lightweight whole-tree or subtree date fold without loading spend/task rollups. */
export async function loadProjectDateWindows(
  db: Database,
  tree?: ProjectTree | Promise<ProjectTree>,
  ids?: ProjectId[],
): Promise<{
  tree: ProjectTree;
  dateWindows: Map<ProjectId, ProjectDateWindow>;
}> {
  if (ids === undefined) {
    // The content dates need no tree: read both at once, not one after the other.
    const [loaded, contentDates] = await Promise.all([
      tree ?? loadProjectTree(db),
      projectContentDates(db),
    ]);
    return {
      tree: loaded,
      dateWindows: aggregateSubtreeDates(loaded.allRows, contentDates),
    };
  }
  const loaded = await (tree ?? loadProjectTree(db));
  const rollupIds = uniq([
    ...ids,
    ...ids.flatMap((id) => collectDescendantIds(loaded.childrenByParent, id)),
  ]);
  const includesHousehold = rollupIds.some(
    (id) => loaded.shortcodeById.get(id) === HOUSEHOLD_PROJECT_SHORTCODE,
  );
  const contentDates = await projectContentDates(
    db,
    includesHousehold ? undefined : rollupIds,
  );
  return {
    tree: loaded,
    dateWindows: aggregateSubtreeDates(loaded.allRows, contentDates),
  };
}

/**
 * The whole load pattern in one call: tree and grouped inputs in parallel,
 * then descendant scoping and subtree aggregation. Four queries total (one for
 * the tree, one shared expense allocation aggregate, and two task aggregates),
 * regardless of how many projects are involved.
 *
 * `ids` scopes returned OWN rollups to those projects plus every live
 * descendant. **Omit it** for the whole-tree variant (`computeAttentionItems`, and
 * `projectDashboardSummary` which feeds it): every id is already covered, so
 * the descendant walk is skipped entirely.
 *
 * Reading a *superset* never changes a caller's numbers — `aggregateSubtree
 * Rollups` only consults a node's own descendants — which is why the dashboard
 * can share one whole-tree load with attention instead of running the pipeline
 * twice.
 *
 * `tree` accepts an already-loaded or in-flight {@link loadProjectTree} result.
 */
export async function loadProjectSubtreeRollups(
  db: Database,
  ids?: ProjectId[],
  tree?: ProjectTree | Promise<ProjectTree>,
): Promise<LiveProjectSubtreeRollups> {
  let loaded: ProjectTree;
  let rollupIds: ProjectId[];
  let inputs: Awaited<ReturnType<typeof projectRollupsAndContentDates>>;

  if (ids === undefined) {
    // Whole-tree callers read the tree and rollup inputs in parallel.
    [loaded, inputs] = await Promise.all([
      tree ?? loadProjectTree(db),
      projectRollupsAndContentDates(db),
    ]);
    rollupIds = loaded.allRows.map((r) => r.id);
  } else {
    // Scoped callers expand descendants from the tree first so expense/task
    // aggregates only touch the requested subtrees.
    loaded = await (tree ?? loadProjectTree(db));
    rollupIds = uniq([
      ...ids,
      ...ids.flatMap((id) => collectDescendantIds(loaded.childrenByParent, id)),
    ]);
    const includesHousehold = rollupIds.some(
      (id) => loaded.shortcodeById.get(id) === HOUSEHOLD_PROJECT_SHORTCODE,
    );
    inputs = await projectRollupsAndContentDates(db, rollupIds, {
      includesHousehold,
    });
  }

  const ownRollups = new Map(
    rollupIds.map((id) => [
      id,
      inputs.ownRollups.get(id) ?? { ...EMPTY_PROJECT_OWN_ROLLUP },
    ]),
  );
  const contentDates = inputs.contentDates;
  return {
    ...loaded,
    ownRollups,
    ownContentDates: contentDates,
    subtreeRollups: aggregateSubtreeRollups(loaded, ownRollups),
    dateWindows: aggregateSubtreeDates(loaded.allRows, contentDates),
    unpricedExpenseIds: inputs.unpricedExpenseIds,
  };
}

/** Stored expensive inputs only; absent computations stay absent, never zero. */
export async function loadStoredProjectRollups(
  db: Database,
  tree?: ProjectTree | Promise<ProjectTree>,
  ids?: readonly ProjectId[],
): Promise<ProjectSubtreeRollups> {
  const loaded = await (tree ?? loadProjectTree(db));
  const stored = await loadStoredDerived(
    db,
    "project",
    ids ?? loaded.allRows.map((row) => row.id),
    ["rollups"],
  );
  const ownRollups = new Map<ProjectId, ProjectOwnRollup>();
  const subtreeRollups = new Map<ProjectId, ProjectSubtreeRollup>();
  const dateWindows = new Map<ProjectId, ProjectDateWindow>();
  const ownContentDates = new Map<ProjectId, ProjectContentDates>();
  for (const row of loaded.allRows) {
    const result = stored.get(row.id)?.get("rollups");
    if (!result?.resultExists) continue;
    const value = projectRollupResult.parse(result.value);
    const { subtree, ...own } = value.rollup;
    ownRollups.set(row.id, own);
    subtreeRollups.set(row.id, subtree);
    dateWindows.set(row.id, value.dateWindow);
    ownContentDates.set(row.id, value.ownContentDates);
  }
  return {
    ...loaded,
    ownRollups,
    subtreeRollups,
    dateWindows,
    ownContentDates,
  };
}
