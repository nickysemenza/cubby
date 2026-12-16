import type { FieldResolutions } from "@cubby/schemas/field-resolution";
import {
  type LedgerPartyId,
  type ProjectId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { ProjectDateWindow, ProjectRollup } from "@cubby/schemas/project";
import type { RawProjectOut } from "@cubby/schemas/work-raw-read";

import type { ProjectParentRow } from "~/domains/project/server/repo/subtree";
import { constraintViolation } from "~/server/errors/app-error";

/** Shape of a `project` row as returned by a plain (no relations) select. */
export type ProjectRow = {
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

/**
 * A project's inherited settings, read from the projects its declared
 * chains (`resolution.inherit`) chose when the tree loaded: `effective`
 * for the value, `withoutOwn` for what it would inherit without its own.
 */
const resolveInheritedProjectSettings = (
  row: Pick<ProjectRow, "id">,
  byId: ReadonlyMap<ProjectId, ProjectParentRow>,
  which: "effective" | "withoutOwn",
) => {
  const sources = byId.get(row.id)?.sources;
  const from = (field: keyof ProjectParentRow["sources"]) => {
    const id = sources?.[field][which] ?? null;
    return id === null ? undefined : byId.get(id);
  };
  const assignee = from("assigneeId") ?? null;
  const locations = from("locations");
  const trade = from("defaultTrade");
  return {
    assignee,
    locations: locations?.locations ?? [],
    defaultTrade: trade?.defaultTrade ?? null,
    locationsSource: locations?.shortcode ?? null,
    tradeSource: trade?.shortcode ?? null,
  };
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

export const projectSettingsFields = (
  row: Pick<
    ProjectRow,
    | "id"
    | "assigneeId"
    | "assigneeMode"
    | "locations"
    | "locationsMode"
    | "defaultTrade"
  >,
  rowsById: ReadonlyMap<ProjectId, ProjectParentRow>,
  rowsByShortcode: ReadonlyMap<string, ProjectParentRow>,
) => {
  const resolved = resolveInheritedProjectSettings(row, rowsById, "effective");
  const fallback = resolveInheritedProjectSettings(row, rowsById, "withoutOwn");
  const reference = (shortcode: string | null) =>
    shortcode
      ? {
          entityKind: "project" as const,
          entityId: shortcode,
          name: rowsByShortcode.get(shortcode)?.name ?? null,
        }
      : null;
  return {
    assigneeId: resolved.assignee?.assigneeShortcode
      ? parseShortcodeFor("ledgerParty", resolved.assignee.assigneeShortcode)
      : null,
    assigneeName: resolved.assignee?.assigneeName ?? null,
    locations: resolved.locations,
    defaultTrade: resolved.defaultTrade,
    fieldResolutions: {
      assigneeId: {
        mode:
          row.assigneeMode === "explicit"
            ? row.assigneeId === null
              ? "none"
              : "explicit"
            : "inherit",
        storedValue:
          row.assigneeMode === "explicit"
            ? (rowsById.get(row.id)?.assigneeShortcode ?? null)
            : null,
        value: resolved.assignee?.assigneeShortcode ?? null,
        fallbackValue: fallback.assignee?.assigneeShortcode ?? null,
        source:
          row.assigneeMode === "explicit"
            ? "Project override"
            : resolved.assignee
              ? "Parent project"
              : "Unassigned",
        sourceEntity:
          row.assigneeMode === "inherit"
            ? reference(resolved.assignee?.shortcode ?? null)
            : null,
        matchesFallback:
          row.assigneeMode === "explicit" &&
          row.assigneeId !== null &&
          row.assigneeId === fallback.assignee?.assigneeId,
        canReset: row.assigneeMode === "explicit",
      },
      locations: {
        mode:
          row.locationsMode === "explicit"
            ? row.locations.length === 0
              ? "none"
              : "explicit"
            : "inherit",
        storedValue: row.locations,
        value: resolved.locations,
        fallbackValue: fallback.locations,
        source:
          row.locationsMode === "explicit"
            ? "Project override"
            : resolved.locationsSource
              ? "Parent project"
              : "No site names",
        sourceEntity:
          row.locationsMode === "inherit"
            ? reference(resolved.locationsSource)
            : null,
        matchesFallback:
          row.locationsMode === "explicit" &&
          row.locations.length > 0 &&
          [...row.locations].sort().join("\0") ===
            [...fallback.locations].sort().join("\0"),
        canReset: row.locationsMode === "explicit",
      },
      defaultTrade: {
        mode: row.defaultTrade === null ? "inherit" : "explicit",
        storedValue: row.defaultTrade,
        value: resolved.defaultTrade,
        fallbackValue: fallback.defaultTrade,
        source:
          row.defaultTrade !== null
            ? "Project override"
            : resolved.tradeSource
              ? "Parent project"
              : "No trade default",
        sourceEntity:
          row.defaultTrade === null ? reference(resolved.tradeSource) : null,
        matchesFallback:
          row.defaultTrade !== null &&
          row.defaultTrade === fallback.defaultTrade,
        canReset: row.defaultTrade !== null,
      },
    } satisfies FieldResolutions,
  };
};
