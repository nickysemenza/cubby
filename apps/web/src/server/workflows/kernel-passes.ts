import { agentTurnAsk } from "~/server/domains/purchase-import/operations/agent-turn-ask";
import { mailAdmissionReleasePass } from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { defineModule, type Pass } from "~/server/kernel/api";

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
  agentAdmissionPass,
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
} from "./purchase-discovery-pass";
import { retentionPass } from "./retention-pass";
import { hostedTurnRetirementPass } from "./runs/hosted-turn-retirement-pass";
import { runsReconcilePass } from "./runs/reconcile-pass";
import { runExecutePass } from "./runs/run-pass";

const WORKFLOW_PASSES: readonly Pass[] = [
  fieldsReconcilePass,
  locationInventoryPass,
  derivedSnapshotPass,
  drainPass,
  retentionPass,
  purchaseDiscoveryPass,
  recordedOrderHistoryPass,
  agentAdmissionPass,
  mailboxDiscoveryPass,
  mailAdmissionReleasePass,
  calendarInvalidatePass,
  runExecutePass,
  runsReconcilePass,
  hostedTurnRetirementPass,
];

export const workflowKernelModule = defineModule({
  name: "workflows",
  asks: [agentTurnAsk],
  passes: WORKFLOW_PASSES,
});
