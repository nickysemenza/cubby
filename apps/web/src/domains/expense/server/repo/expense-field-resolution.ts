import type { CostType } from "@cubby/schemas/expense-fields";
import {
  type ExpenseLineKind,
  isPurchaseAdjustmentExpense,
} from "@cubby/schemas/expense-line-kind";
import type {
  FieldResolution,
  FieldResolutions,
} from "@cubby/schemas/field-resolution";

import { isStandaloneExpenseDiscard } from "~/domains/expense/server/policy/expense-discard";

type Source = NonNullable<FieldResolution["sourceEntity"]>;

/** A field's own value, its effective value, and the value a reset reads. */
type Layers = {
  stored: string | null;
  value: string | null;
  fallback: string | null;
};

/** What decides an Expense's project, outing, trade and cost type, whether the
 * line is saved or still a draft. `shares` are an adjustment's loaded principal
 * lines; a draft has none to name yet. */
type ExpenseFieldFacts = {
  line: Parameters<typeof isStandaloneExpenseDiscard>[0] & {
    lineKind: ExpenseLineKind;
    costType?: CostType | null;
  };
  purchase: Source | null;
  project: Layers & { name: string | null; fromPurchase: boolean };
  outing: Layers & { name: string | null };
  trade: Layers & { fromPurchase: boolean };
  shares?: {
    projects: readonly (string | null)[];
    lines: readonly {
      basis: string;
      trades: readonly string[];
      costTypes: readonly string[];
    }[];
  };
};

const layered = (
  { stored, value, fallback }: Layers,
  parent: Source | null,
  own: Source | null = null,
): FieldResolution => ({
  mode: stored ? "explicit" : "inherit",
  storedValue: stored,
  value,
  fallbackValue: fallback,
  sourceEntity: value === null ? null : stored ? own : parent,
  canReset: stored !== null,
});

/** An adjustment follows its principals' shares: one shared value reads as that
 * value, several as none. */
export const allocatedResolution = (
  values: readonly string[] | undefined,
  storedValue: string | null = null,
): FieldResolution => {
  const distinct = [...new Set(values)];
  const value = distinct.length === 1 ? distinct[0]! : null;
  return {
    mode: "allocated",
    storedValue,
    value,
    ...(values && value === null
      ? { emptyReason: distinct.length ? "mixed" : "unset" }
      : {}),
    fallbackValue: null,
    sourceEntity: null,
    canReset: false,
  };
};

export function expenseFieldResolutions({
  line,
  purchase,
  project,
  outing,
  trade,
  shares,
}: ExpenseFieldFacts): FieldResolutions {
  const unclassified = line.lineKind === "unclassified";
  const adjustment = isPurchaseAdjustmentExpense(line);
  const named = (
    entityKind: "project" | "outing",
    { value, name }: { value: string | null; name: string | null },
  ) => (value ? { entityKind, entityId: value, name } : null);
  const projectRef = named("project", project);
  const outingRef = named("outing", outing);
  const resolutions: FieldResolutions = {
    projectId: layered(
      project,
      project.fromPurchase ? purchase : projectRef,
      projectRef,
    ),
    outingId: {
      ...layered(outing, purchase ?? outingRef, outingRef),
      ...(outing.value || outing.stored ? {} : { mode: "none" }),
    },
  };
  if (unclassified) resolutions.projectId!.mode = "none";
  if (adjustment) {
    const projects = new Set(shares?.projects.filter(Boolean));
    Object.assign(resolutions.projectId!, {
      mode: "allocated",
      sourceEntity: purchase,
      ...(shares && project.value === null
        ? { emptyReason: projects.size > 1 ? "mixed" : "unset" }
        : {}),
    });
  }
  // A typed trade on an adjustment keeps it (and its cost type) explicit.
  if (adjustment && !trade.stored && shares?.lines.length !== 0) {
    resolutions.trade = allocatedResolution(
      shares?.lines.flatMap((share) => share.trades),
    );
    // With no item line to follow, an adjustment keeps its own cost type.
    if (!shares?.lines.every((share) => share.basis === "default"))
      resolutions.costType = allocatedResolution(
        shares?.lines.flatMap((share) => share.costTypes),
        line.costType ?? null,
      );
    return resolutions;
  }
  const discard = isStandaloneExpenseDiscard(line);
  resolutions.trade = {
    ...layered(trade, trade.fromPurchase ? purchase : projectRef),
    // A saved line with no trade and no fallback has no source to follow.
    ...(!trade.stored &&
    !trade.value &&
    (shares !== undefined || unclassified || discard)
      ? { mode: "none" }
      : {}),
    // A required trade cannot be cleared onto nothing.
    canReset:
      trade.stored !== null &&
      (line.lineKind !== "principal" || trade.fallback !== null || discard),
  };
  return resolutions;
}
