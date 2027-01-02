import { type LedgerPartyId, type ProjectId } from "@cubby/schemas/identifiers";
import type { ProjectDateWindow, ProjectRollup } from "@cubby/schemas/project";
import type { RawProjectOut } from "@cubby/schemas/work-raw-read";

import { constraintViolation } from "~/server/errors/app-error";

/** Shape of a `project` row as returned by a plain (no relations) select. */
type ProjectRow = {
  id: ProjectId;
  shortcode: string;
  name: string;
  status: RawProjectOut["status"];
  kind: RawProjectOut["kind"];
  assigneeId: LedgerPartyId | null;
  assigneeMode: "inherit" | "explicit";
  locations: string[];
  locationsMode: "inherit" | "explicit";
  defaultTrade: RawProjectOut["defaultTrade"];
  costEstimate: number | null;
  costEstimateUpper: number | null;
  estimateMode: RawProjectOut["estimateMode"];
  parentProjectId: ProjectId | null;
  startDate: string | null;
  endDate: string | null;
  emoji?: string | null;
  notes: string | null;
  googleDriveFolderUrl: string | null;
  portfolioUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * The upper estimate to store with a write, or undefined to leave it alone.
 * A write that names an upper below its estimate is refused. A write that
 * only moves the estimate (every client that predates the range) instead
 * clears an upper it has overtaken, and the audit log records both changes.
 */
export const upperEstimateToStore = (
  before: Pick<ProjectRow, "costEstimate" | "costEstimateUpper"> | null,
  data: { costEstimate?: number | null; costEstimateUpper?: number | null },
): number | null | undefined => {
  const estimate =
    data.costEstimate === undefined
      ? (before?.costEstimate ?? null)
      : data.costEstimate;
  const bounds = (upper: number) => estimate !== null && upper >= estimate;
  const requested = data.costEstimateUpper;
  if (requested === undefined) {
    const stored = before?.costEstimateUpper ?? null;
    return stored === null || bounds(stored) ? undefined : null;
  }
  if (requested !== null && !bounds(requested))
    constraintViolation(
      estimate === null
        ? "Set a cost estimate before its upper estimate."
        : "The upper estimate must be at least the cost estimate.",
    );
  return requested;
};

/** This project's own (non-recursive) rollup — see `ProjectRollup`'s doc comment. */
export type ProjectOwnRollup = Omit<ProjectRollup, "subtree">;
export type ProjectSubtreeRollup = ProjectRollup["subtree"];

/** Own-rollup zeros — the per-project aggregate for a project with no expenses/tasks yet. */
export const EMPTY_PROJECT_OWN_ROLLUP: ProjectOwnRollup = {
  spent: 0,
  actualSpent: 0,
  committedSpent: 0,
  credits: 0,
  expenseCount: 0,
  taskCount: 0,
  doneTaskCount: 0,
};

/**
 * A project's OWN dated content bounds — min/max over its live tasks and
 * expenses, before any parent/child folding. See analytics.ts's
 * `projectRollupsAndContentDates` and subtree.ts's `aggregateSubtreeDates`.
 */
export type ProjectContentDates = {
  contentStart: string | null;
  contentEnd: string | null;
};

/** Content-date zeros — a project with no dated tasks or expenses. */
export const EMPTY_PROJECT_CONTENT_DATES: ProjectContentDates = {
  contentStart: null,
  contentEnd: null,
};

/** A project with no dates from any source. */
export const EMPTY_PROJECT_DATE_WINDOW: ProjectDateWindow = {
  derivedStart: null,
  derivedEnd: null,
  effectiveStart: null,
  effectiveEnd: null,
  startSource: "none",
  endSource: "none",
};

/**
 * Null-tolerant min/max over plain `"YYYY-MM-DD"` dates, where null means
 * "no bound from this source" rather than a value to compare — so
 * `minPlainDate(null, x) === x`, not null. Zero-padded ISO dates order
 * correctly under plain string comparison, the same assumption `gantt-date.ts`
 * and the task board's sort already make.
 */
export const minPlainDate = (
  a: string | null,
  b: string | null,
): string | null => (a == null ? b : b == null ? a : a < b ? a : b);

export const maxPlainDate = (
  a: string | null,
  b: string | null,
): string | null => (a == null ? b : b == null ? a : a > b ? a : b);

/** Subtree-rollup zeros — a project with no live descendants. */
export const EMPTY_PROJECT_SUBTREE_ROLLUP: ProjectSubtreeRollup = {
  spent: 0,
  actualSpent: 0,
  committedSpent: 0,
  credits: 0,
  expenseCount: 0,
  taskCount: 0,
  doneTaskCount: 0,
  projectCount: 0,
  costEstimate: null,
};
