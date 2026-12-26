import { mailCoverageView } from "@cubby/schemas/mail-coverage";
import { z } from "zod";

const sourcesViewSchema = z.enum([
  "overview",
  "mail",
  "reconciliation",
  "history",
]);
export type SourcesView = z.infer<typeof sourcesViewSchema>;

export const sourcesSearchSchema = z.object({
  view: sourcesViewSchema.optional().catch(undefined),
  /** Deep-linked source row ID to expand and focus in the unified Sources list. */
  source: z.string().max(100).optional().catch(undefined),
  /** Deep-linked diagnostic group key (`type:kind:reason`) from Work or Pipelines. */
  focus: z.string().max(200).optional().catch(undefined),
  vendor: z.string().optional(),
  mailbox: z.string().optional(),
  account: z.string().optional(),
  mailView: mailCoverageView.optional().catch(undefined),
});
export type SourcesSearch = z.output<typeof sourcesSearchSchema>;

/** Resolve the active Sources view, opening Mail when a mail deep-link param is present. */
export function resolveSourcesView(search: SourcesSearch): SourcesView {
  if (search.view) return search.view;
  if (search.vendor || search.mailbox || search.account || search.mailView) {
    return "mail";
  }
  return "overview";
}
