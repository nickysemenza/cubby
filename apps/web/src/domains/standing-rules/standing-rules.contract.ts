import {
  standingRuleApproveInputSchema,
  standingRuleCreateInputSchema,
  standingRuleDeleteInputSchema,
  standingRuleDeleteOutputSchema,
  standingRuleListInputSchema,
  standingRuleListOutputSchema,
  standingRulePreviewClustersInputSchema,
  standingRulePreviewClustersOutputSchema,
  standingRuleRecordSchema,
  standingRuleUpdateInputSchema,
} from "@cubby/schemas/standing-rule";

import { defineContract, mutation, query } from "~/contracts/define";

/** Rule changes alter how held statement rows and Needs you cards resolve. */
const RULE_INVALIDATES = [
  "sourceTransactionRecord",
  "financialTransaction",
  "machinery",
] as const;

export const standingRulesContract = defineContract(
  "standingRules",
  {
    list: query({
      native: true,
      description:
        "List live standing rules (RUL-…), optionally filtered by domain (finance, email, purchase) or status (proposed, active, disabled). Rules sort by domain, priority (lower first), then age, with hit counts.",
      input: standingRuleListInputSchema,
      output: standingRuleListOutputSchema,
      cache: { tags: [["sourceTransactionRecord"]] },
    }),
    previewClusters: query({
      native: true,
      description:
        "Group open, ready, unbooked statement rows by account, normalized descriptor and direction, largest first, with open count, total absolute amount in minor units, a sample record and the active or proposed rule that would claim each group. Read before creating a finance rule.",
      input: standingRulePreviewClustersInputSchema,
      output: standingRulePreviewClustersOutputSchema,
      cache: { tags: [["sourceTransactionRecord"]] },
    }),
    create: mutation({
      description:
        "Create a standing rule. A finance rule matches statement rows by account, source, direction and an exact, contains or regex pattern on descriptor, merchant or category, and sets their transaction kind or ignores them. Match and outcome must share a domain. Defaults to active at priority 100.",
      input: standingRuleCreateInputSchema,
      output: standingRuleRecordSchema,
      invalidates: RULE_INVALIDATES,
    }),
    update: mutation({
      native: true,
      description:
        "Change a live standing rule's label, match, outcome, priority or status (disable to pause it). Its domain cannot change.",
      input: standingRuleUpdateInputSchema,
      output: standingRuleRecordSchema,
      invalidates: RULE_INVALIDATES,
    }),
    delete: mutation({
      native: true,
      description:
        "Retire a standing rule. Outcomes it already produced stay recorded.",
      input: standingRuleDeleteInputSchema,
      output: standingRuleDeleteOutputSchema,
      destructive: true,
      invalidates: RULE_INVALIDATES,
    }),
    approve: mutation({
      native: true,
      description:
        "Activate an AI-proposed standing rule so reconciliation applies it. An already active rule is returned unchanged; a disabled rule is refused.",
      input: standingRuleApproveInputSchema,
      output: standingRuleRecordSchema,
      invalidates: RULE_INVALIDATES,
    }),
  },
  { exposure: "capability", mcpToolGroup: "machinery" },
);
