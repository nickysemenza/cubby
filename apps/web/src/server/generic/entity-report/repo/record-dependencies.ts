import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";

import {
  resolveOrThrow,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { reportDependency } from "./dependency";

/** One live identity per entity in the request; loaders consume the parsed id. */
const recordIdentity = <E extends ShortcodeEntity>(entity: E) =>
  reportDependency(({ request: { db, id } }) => resolveOrThrow(db, entity, id));

export const runId = reportDependency(async ({ request: { db, id: code } }) => {
  const id = await resolveLiveShortcode(db, code, "run");
  if (!id) throw new Error("Import run was not found");
  return id;
});
/** The person this login belongs to, or null before anyone links one. */
export const reportMember = reportDependency(({ request }) => request.viewer());
/**
 * Runs belong to a person. A login without one reads this instead of an error,
 * which would fail every other report the page asked for with it.
 */
export const RUNS_NEED_A_PERSON = {
  blocks: [
    {
      kind: "note" as const,
      text: "Link this login to a person to see its runs.",
    },
  ],
};
export const projectId = recordIdentity("project");
export const productId = recordIdentity("product");
export const purchaseId = recordIdentity("purchase");
export const recipeId = recordIdentity("recipe");
export const locationId = recordIdentity("location");
export const cookbookId = recordIdentity("cookbook");
