import { productCoverLookupPass } from "~/server/domains/product/service/cover-lookup";
import { agentTurnAsk } from "~/server/domains/purchase-import/operations/agent-turn-ask";
import { mailAdmissionReleasePass } from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { shopSyncPass } from "~/server/domains/shop/operations/sync";
import { defineModule, type Pass } from "~/server/kernel/declare";
import { recheckCausePass } from "~/server/kernel/recheck-cause";

import { derivedCatchUpPass } from "./derived-catch-up-pass";
import { derivedSnapshotPass } from "./derived-snapshot-pass";
import { drainPass } from "./drain-pass";
/**
 * The workflow module's passes: retention, purchase admission, scheduled
 * daytime actions, snapshot maintenance, automatic Product covers, and hosted
 * turn retirement.
 */
import { locationInventoryPass } from "./location-inventory-pass";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
} from "./purchase-discovery-pass";
import { retentionPass } from "./retention-pass";
import { hostedTurnRetirementPass } from "./runs/hosted-turn-retirement-pass";
import {
  dailyMaintenancePass,
  fundingResumePass,
  oauthPrunePass,
  probeReleasePass,
} from "./scheduled-actions-pass";

const WORKFLOW_PASSES: readonly Pass[] = [
  shopSyncPass,
  locationInventoryPass,
  productCoverLookupPass,
  derivedCatchUpPass,
  derivedSnapshotPass,
  drainPass,
  retentionPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
  mailboxDiscoveryPass,
  mailAdmissionReleasePass,
  hostedTurnRetirementPass,
  recheckCausePass,
  probeReleasePass,
  fundingResumePass,
  oauthPrunePass,
  dailyMaintenancePass,
];

export const workflowKernelModule = defineModule({
  name: "workflows",
  asks: [agentTurnAsk],
  passes: WORKFLOW_PASSES,
});
