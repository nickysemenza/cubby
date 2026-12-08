import { projectShortcode, taskShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

export const projectGraphFocusSchema = z
  .union([projectShortcode, taskShortcode])
  .optional();

export const projectGraphSearchSchema = z.object({
  projectId: projectShortcode.optional().catch(undefined),
  focus: projectGraphFocusSchema.catch(undefined),
  direction: z
    .enum(["all", "upstream", "downstream"])
    .optional()
    .catch(undefined),
  workKind: z.enum(["all", "project", "task"]).optional().catch(undefined),
  graphLocation: z.string().optional().catch(undefined),
  groupByLocation: z.boolean().optional().catch(undefined),
  grouped: z.boolean().optional().catch(undefined),
  completed: z.boolean().optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  reduce: z.boolean().optional().catch(undefined),
});
