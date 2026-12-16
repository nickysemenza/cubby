import {
  approveStandingRule,
  createStandingRule,
  deleteStandingRule,
  listStandingRules,
  previewStandingRuleClusters,
  updateStandingRule,
} from "~/domains/standing-rules/server/repo/standing-rules";
import { standingRulesContract } from "~/domains/standing-rules/standing-rules.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const standingRulesHandlers = implementOperationDomain(
  standingRulesContract,
  {
    list: async (context, input) => ({
      items: await listStandingRules(context.db, input),
    }),
    previewClusters: async (context, input) => ({
      clusters: await previewStandingRuleClusters(context.db, input),
    }),
    create: (context, input) =>
      createStandingRule(context.db, input, context.actorContext),
    update: (context, input) =>
      updateStandingRule(context.db, input, context.actorContext),
    delete: (context, input) =>
      deleteStandingRule(context.db, input, context.actorContext),
    approve: (context, input) =>
      approveStandingRule(context.db, input, context.actorContext),
  },
);
