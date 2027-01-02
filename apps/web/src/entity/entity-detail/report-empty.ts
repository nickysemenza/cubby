import type { ReportBlock } from "@cubby/schemas/entity-report";

const some = (list: readonly unknown[] | undefined) => (list?.length ?? 0) > 0;

/**
 * Whether a report has nothing to show and nothing to do: no blocks, or only
 * empty lists. The page planner hides a section by it and the report's own
 * body goes quiet by it, so the two never disagree.
 */
export const reportIsEmpty = (blocks: readonly ReportBlock[]): boolean =>
  blocks.every((block) => {
    if (block.kind === "table") return block.rows.length === 0;
    if (block.kind === "checklist") return block.items.length === 0;
    if (block.kind !== "records") return false;
    return !(
      some(block.rows) ||
      some(block.actions) ||
      some(block.verbs) ||
      some(block.commands) ||
      some(block.links) ||
      block.form !== undefined
    );
  });
