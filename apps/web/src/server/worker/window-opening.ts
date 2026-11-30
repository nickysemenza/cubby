import type { WorkWindow } from "@cubby/schemas/kernel/work-windows";

import type { Database } from "~/server/db/database";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import {
  NEEDS_YOU_DECIDE,
  openWorkWindowOnce,
  startPass,
} from "~/server/kernel/api";
import {
  mailboxDiscoveryPass,
  purchaseDiscoveryPass,
} from "~/server/workflows/purchase-discovery-pass";
import { retentionPass } from "~/server/workflows/retention-pass";
import { runsReconcilePass } from "~/server/workflows/runs/reconcile-pass";

export function startWindowPasses(
  db: Database,
  window: WorkWindow,
): Promise<boolean> {
  return openWorkWindowOnce(db, window.occurrence, async (tx) => {
    for (const pass of [runsReconcilePass, retentionPass])
      await startPass(tx, pass, { revive: true });
    // Cubby applies member precedents to Needs you items that arrived since.
    await startPass(tx, NEEDS_YOU_DECIDE);
    // New mail: the census, Email suggestions and Gmail mailbox
    // planning. Spent discovery Passes resume through a member
    // retry in Work.
    if (window.opens.includes("mail.new"))
      for (const pass of [
        purchaseDiscoveryPass,
        "email.purchase-discovery",
        mailboxDiscoveryPass,
      ])
        await startPass(tx, pass);
    await requestDerivedRebuild(tx, { force: false });
  });
}
