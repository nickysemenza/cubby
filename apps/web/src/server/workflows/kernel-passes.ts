import { agentTurnAsk } from "~/server/domains/purchase-import/operations/agent-turn-ask";
import { mailAdmissionReleasePass } from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { shopSyncPass } from "~/server/domains/shop/operations/sync";
import { defineModule, type Pass } from "~/server/kernel/api";
import { recheckCausePass } from "~/server/kernel/recheck-cause";

import { calendarInvalidatePass } from "./calendar-invalidate-pass";
import { derivedSnapshotPass } from "./derived-snapshot-pass";
import { drainPass } from "./drain-pass";
import { fieldsReconcilePass } from "./fields-reconcile-pass";
/**
 * The workflow module's passes: Run execution, stopped-execution
 * reconciliation, retention, purchase admission and calendar invalidation.
 */
import { locationInventoryPass } from "./location-inventory-pass";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
} from "./purchase-discovery-pass";
import { retentionPass } from "./retention-pass";
import { hostedTurnRetirementPass } from "./runs/hosted-turn-retirement-pass";
import { runsReconcilePass } from "./runs/reconcile-pass";
import { runExecutePass } from "./runs/run-pass";

const WORKFLOW_PASSES: readonly Pass[] = [
  shopSyncPass,
  fieldsReconcilePass,
  locationInventoryPass,
  derivedSnapshotPass,
  drainPass,
  retentionPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
  mailboxDiscoveryPass,
  mailAdmissionReleasePass,
  calendarInvalidatePass,
  runExecutePass,
  runsReconcilePass,
  hostedTurnRetirementPass,
  recheckCausePass,
];

export const workflowKernelModule = defineModule({
  name: "workflows",
  asks: [agentTurnAsk],
  passes: WORKFLOW_PASSES,
});
