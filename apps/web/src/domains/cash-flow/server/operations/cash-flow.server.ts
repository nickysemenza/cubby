import { cashFlowProjection } from "~/domains/cash-flow/server/repo/projection";
import { cashFlowContract } from "~/domains/finance/finance.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const cashFlowHandlers = implementOperationDomain(cashFlowContract, {
  projection: (context, input) => cashFlowProjection(context.db, input),
});
