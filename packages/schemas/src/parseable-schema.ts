import type { z } from "zod";

/**
 * Narrow structural contract for any Zod v4 schema that only needs `parse` /
 * `safeParse` and `z.input<S>` / `z.output<S>` inference.
 *
 * Extending `z.core.$ZodType` instead of classic `z.ZodType` avoids forcing
 * TypeScript to structurally compare all ~50 polymorphic-`this` methods on
 * `ZodType` for every distinct schema in nested constraints, parameters, or
 * annotations.
 */
export interface ParseableSchema<
  Output = unknown,
  Input = unknown,
> extends z.core.$ZodType<Output, Input> {
  parse(data: unknown): z.output<this>;
  safeParse(data: unknown): z.ZodSafeParseResult<z.output<this>>;
}
