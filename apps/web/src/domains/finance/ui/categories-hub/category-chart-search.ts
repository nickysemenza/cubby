import { z } from "zod";

/** The trees the category chart draws; the first is the default. */
const categoryChartTree = z.enum(["items", "spending", "colors", "locations"]);
export type CategoryChartTree = z.infer<typeof categoryChartTree>;

export const categoryChartSearch = z.object({
  tree: categoryChartTree.optional().catch(undefined),
  /** Left out when slices are sized by amount. */
  width: z.literal("equal").optional().catch(undefined),
  /** The node the chart is zoomed into. */
  focus: z.string().optional().catch(undefined),
  /** The slice whose records are listed beside the chart. */
  slice: z.string().optional().catch(undefined),
  /** The spending window; `from` may be "all". */
  from: z.string().optional().catch(undefined),
  to: z.string().optional().catch(undefined),
});
export type CategoryChartSearch = z.infer<typeof categoryChartSearch>;
