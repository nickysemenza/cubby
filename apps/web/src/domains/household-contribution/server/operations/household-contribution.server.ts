import { householdContributionContract } from "~/domains/household-contribution/household-contribution.contract";
import {
  householdContributionLedger,
  projectContribution,
} from "~/domains/household-contribution/server/repo/reports";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const householdContributionHandlers = implementOperationDomain(
  householdContributionContract,
  {
    ledger: (context, input) => householdContributionLedger(context.db, input),
    project: (context, input) => projectContribution(context.db, input),
  },
);
