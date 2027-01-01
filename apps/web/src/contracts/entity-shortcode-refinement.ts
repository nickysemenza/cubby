import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { z } from "zod";

export function refineOptionalEntityShortcode(
  value: { entity?: string | undefined; id: string },
  ctx: z.RefinementCtx,
) {
  if (!value.entity) return;
  const parsed = parseShortcode(value.id);
  if (!parsed || parsed.type !== value.entity) {
    ctx.addIssue({
      code: "custom",
      path: ["id"],
      message: "expected a shortcode for the declared entity",
    });
  }
}
