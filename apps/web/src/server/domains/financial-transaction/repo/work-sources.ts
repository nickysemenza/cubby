import {
  allocationCohort,
  duplicatePurchaseCohort,
  duplicateSpendCohort,
  settlementCohort,
} from "~/server/domains/financial-transaction/repo/work-facts";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

/** Retired under ADR 0036: `ScopeState` / `ScopeDirty` money problem sources are no longer projected. */
const retiredMoneyProblemSource = ({
  id,
  entity,
  reconciler,
  label,
}: {
  id: string;
  entity: "purchase" | "expense" | "financialTransaction";
  reconciler: "purchaseEvent" | "bankEvent";
  label: string;
}): WorkSource => {
  const dynamic = id === settlementCohort;
  return {
    id,
    entity,
    family: "reconciliation",
    executor: dynamic ? "dynamic" : "agent",
    executors: dynamic ? ["agent", "external"] : ["agent"],
    link: { kind: "record" },
    reasons: [{ key: id, label }],
    preserveReason: true,
    causeIdentity: { reconciler, gapKind: "decision" },
    candidates: async () => null,
  };
};

export const moneyProblemWorkSources = (): WorkSource[] => [
  retiredMoneyProblemSource({
    id: settlementCohort,
    entity: "purchase",
    reconciler: "purchaseEvent",
    label: "Purchase financial settlement mismatch",
  }),
  retiredMoneyProblemSource({
    id: duplicateSpendCohort,
    entity: "expense",
    reconciler: "purchaseEvent",
    label: "Possible duplicate spend",
  }),
  retiredMoneyProblemSource({
    id: duplicatePurchaseCohort,
    entity: "purchase",
    reconciler: "purchaseEvent",
    label: "Possible duplicate purchase",
  }),
  retiredMoneyProblemSource({
    id: allocationCohort,
    entity: "financialTransaction",
    reconciler: "bankEvent",
    label: "Financial transaction allocation defect",
  }),
];
