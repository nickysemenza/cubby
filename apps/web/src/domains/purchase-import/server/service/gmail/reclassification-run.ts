import { mailReclassificationCheckpoint } from "@cubby/schemas/email-actions";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";

import {
  readReclassificationReceiptByKey,
  readReclassificationReceiptsByKeys,
  reclassificationReceiptKey,
} from "~/domains/purchase-import/server/repo/gmail/reclassification-receipt";
import {
  replaceRunCheckpointSql,
  writeRunningAttemptProgress,
} from "~/domains/run/server/repo/ai-work-state";
import type { Database } from "~/server/db";
import type { WorkflowRunParams } from "~/server/workflows/runs/contract";
import { claimWorkflowRun } from "~/server/workflows/runs/lifecycle";

import {
  type ReclassificationPorts,
  executeReclassificationTarget,
} from "./reclassification-target";

/**
 * Advances a relevance reclassification Run by one captured Email per page;
 * model Answers and the Run checkpoint survive retries.
 */
export async function advanceReclassificationRun(
  db: Database,
  params: WorkflowRunParams,
  ports?: ReclassificationPorts,
) {
  const owner = await claimWorkflowRun(db, params);
  if (!owner) return null;
  if (owner.purpose === "ai_refresh")
    throw new Error("This Run has no current fields scope to resume");
  const input = mailReclassifyRunInput.parse(owner.input);
  const saved = mailReclassificationCheckpoint.safeParse(owner.progress);
  const results = saved.success ? [...saved.data.results] : [];
  const next = input.emails[results.length];
  if (next) {
    const first = await readReclassificationReceiptByKey(
      db,
      owner.id,
      next.emailId,
      next.checksum,
    );
    if (first) {
      results.push(first.result);
      const rest = input.emails.slice(results.length);
      if (rest.length) {
        const byKey = await readReclassificationReceiptsByKeys(
          db,
          owner.id,
          rest.map((item) =>
            reclassificationReceiptKey(owner.id, item.emailId, item.checksum),
          ),
        );
        for (const item of rest) {
          const receipt = byKey.get(
            reclassificationReceiptKey(owner.id, item.emailId, item.checksum),
          );
          if (!receipt || receipt.emailId !== item.emailId) break;
          results.push(receipt.result);
        }
      }
    }
  }
  const target = input.emails[results.length];
  if (target)
    results.push(await executeReclassificationTarget(db, owner, target, ports));
  const complete = results.length === input.emails.length;
  const failed = results.some((result) => result.outcome === "failed");
  const checkpoint = mailReclassificationCheckpoint.parse({
    kind: "mail_reclassification",
    version: 1,
    attempt: params.attempt,
    complete,
    results,
  });
  await writeRunningAttemptProgress(db, owner.id, params.attempt, {
    progress: replaceRunCheckpointSql(checkpoint),
    ...(complete
      ? {
          status: failed ? "failed" : "completed",
          endedAt: new Date(),
          failureCode: failed ? "ai_work_failed" : null,
          dispatchError: null,
        }
      : {}),
  });
  return input.emails.length - results.length;
}
