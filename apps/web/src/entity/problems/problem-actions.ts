import { problemActionCapabilities } from "@cubby/schemas/entity-definitions/problems/problem-actions";
import type { ProblemAction } from "@cubby/schemas/entity-definitions/problems/problem-query";
import type { ComponentType } from "react";

import type { WorkActionProps } from "~/entity/work-queue/work-action-props";

type ProblemActionCapabilities = typeof problemActionCapabilities;
type ActionProps<A extends ProblemAction> = WorkActionProps<
  A["scope"] extends "item" ? "item" : "group"
>;

/**
 * What performs each declared action, shaped by the declarations above: a
 * missing, extra or renamed Problem or verb is a compile error in the table
 * `features/registry.tsx` fills, and each handler receives the target its
 * declared scope implies.
 */
export type ProblemActionHandlers = {
  readonly [K in keyof ProblemActionCapabilities]: {
    readonly [
      A in ProblemActionCapabilities[K][number] as A["id"]
    ]: ComponentType<ActionProps<A>>;
  };
};
