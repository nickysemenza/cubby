import { z } from "zod";

const isProviderUrl = (
  value: string,
  matches: (url: URL) => boolean,
): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && matches(url);
  } catch {
    return false;
  }
};

export const googleDriveFolderUrl = z
  .string()
  .trim()
  .transform((value) => (value === "" ? null : value))
  .pipe(z.string().nullable())
  .nullable()
  .refine(
    (value) =>
      value === null ||
      isProviderUrl(
        value,
        (url) =>
          url.hostname === "drive.google.com" &&
          /^\/drive\/(?:u\/\d+\/)?folders\/[^/]+\/?$/.test(url.pathname),
      ),
    "Enter a valid Google Drive folder URL",
  )
  .describe(
    "Complete HTTPS drive.google.com folder URL; empty input clears the field",
  );

export const portfolioUrl = z
  .string()
  .trim()
  .transform((value) => (value === "" ? null : value))
  .pipe(z.string().nullable())
  .nullable()
  .refine(
    (value) =>
      value === null ||
      isProviderUrl(
        value,
        (url) =>
          url.hostname === "nickysemenza.com" && /^\/[^/]+/.test(url.pathname),
      ),
    "Enter a valid nickysemenza.com URL",
  )
  .describe(
    "Complete HTTPS nickysemenza.com URL for the portfolio page; empty input clears the field",
  );

export const projectStatusValues = [
  "planning",
  "not_started",
  "in_progress",
  "done",
] as const;
export const projectStatusSchema = z.enum(projectStatusValues);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

/** Live projects are the non-completed members of the status vocabulary. */
export const LIVE_PROJECT_STATUSES = projectStatusSchema.exclude([
  "done",
]).options;
const liveProjectStatuses: ReadonlySet<ProjectStatus> = new Set(
  LIVE_PROJECT_STATUSES,
);
export const isLiveProjectStatus = (status: ProjectStatus): boolean =>
  liveProjectStatuses.has(status);

export const PROJECT_STATUS_LABELS = {
  planning: "Planning",
  not_started: "Not started",
  in_progress: "In progress",
  done: "Done",
} as const satisfies Record<ProjectStatus, string>;

/** How a sub-project's budget relates to its parent's inclusive estimate. */
const projectEstimateModeValues = ["included", "extra"] as const;
export const projectEstimateModeSchema = z.enum(projectEstimateModeValues);
export type ProjectEstimateMode = z.infer<typeof projectEstimateModeSchema>;

export const projectKindValues = [
  "furniture",
  "workshop",
  "household",
  "residence",
  "renovation",
  "garden",
  "trip",
  "software",
] as const;
export const projectKindSchema = z.enum(projectKindValues);
export type ProjectKind = z.infer<typeof projectKindSchema>;

/**
 * Depth cap for every project-tree walk — children-map traversals, ancestor
 * walks, and the browser-side WBS/Gantt builders alike. A defensive backstop
 * against a corrupt/cyclic tree, never a real limit: `parentProjectId` is
 * documented as arbitrary-depth below, and the create/update cycle guard
 * (repo/project/crud.ts) means a well-formed tree never gets remotely close.
 *
 * It lives here, in the dependency-light schema package, because the same
 * number has to hold on both sides of the wire — server folds
 * (repo/project/subtree.ts) and the client walks over the rows they produce
 * (domains/project/ui/project-forest.ts) — and three copies of a magic 100 is how
 * they drift.
 */
export const MAX_PROJECT_TREE_DEPTH = 100;

/** Standing household spending bucket; independent of mutable names. */
export const HOUSEHOLD_PROJECT_SHORTCODE = "PRJ-HSHD";
