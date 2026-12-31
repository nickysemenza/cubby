import type { ReportBlock } from "@cubby/schemas/entity-report";

import { overviewRows } from "./plan/plan-detail-page";

/**
 * Whether a section's overview holds back some of a block's rows. The page
 * offers View all by it and the block draws by it, so the two never disagree.
 * Rows the member answers together, a filmstrip that pages itself, a timeline's
 * steps and a list behind its own disclosure stay whole.
 */
export const isCutTo = (block: ReportBlock, limit: number | null): boolean =>
  (block.kind === "table" &&
    block.holdsRows === true &&
    overviewRows(limit, block.rows.length) !== null) ||
  (block.kind === "records" &&
    overviewRows(limit, block.rows.length) !== null &&
    block.presentation === undefined &&
    block.disclosureLabel === undefined &&
    block.form === undefined &&
    !block.rows.some((row) => row.choice));

/** The rows a report's section counts in its heading: its own list, when it is one. */
export const reportListCount = (
  blocks: readonly ReportBlock[],
): number | undefined =>
  blocks.flatMap((block) =>
    block.kind === "table" && block.holdsRows ? [block.rows.length] : [],
  )[0];
