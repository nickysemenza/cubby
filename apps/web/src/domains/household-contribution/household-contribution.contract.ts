import {
  householdContributionLedgerInput,
  householdContributionLedgerOut,
  householdContributionTermEvidenceInput,
  householdContributionTermEvidenceOut,
  projectContributionInput,
  projectContributionOut,
} from "@cubby/schemas/household-contribution";

import { defineContract, query } from "~/contracts/define";

export const householdContributionContract = defineContract(
  "householdContribution",
  {
    ledger: query({
      readPolicy: "strong",
      description:
        "The household-wide contribution ledger as of a date (today when omitted). Positions include Expenses and Ledger Transfers dated through that day; evidence-gap counts describe currently attached Financial Transaction evidence. Never records attribution, transfers, or evidence.",
      input: householdContributionLedgerInput,
      output: householdContributionLedgerOut,
    }),
    termEvidence: query({
      readPolicy: "strong",
      description:
        "Authoritative role-scoped evidence rows for one term of a party's household contribution equation (funded, consumed, transfers_sent, or transfers_received) over an optional [since, asOf] window. Uses the same allocation and transfer rules as the household ledger so totalCents reconciles to the exact cent.",
      input: householdContributionTermEvidenceInput,
      output: householdContributionTermEvidenceOut,
    }),
    project: query({
      description:
        "Whole-group cost, initial funding, consumption, and attribution gaps for one Project, optionally including descendants. Includes planned future Expenses and excludes later household-wide transfers.",
      input: projectContributionInput,
      output: projectContributionOut,
    }),
  },
  { exposure: "capability", mcpToolGroup: "finance" },
);
