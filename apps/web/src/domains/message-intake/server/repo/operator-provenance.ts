import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import type { MessageIntakeEntityRef } from "@cubby/schemas/message-intake";

import type { Database } from "~/server/db";

import { messageIntakeOperatorBlock } from "./report-message-intake";

/**
 * Append the message intake provenance of `ref` to a domain's operator report,
 * so a record a forwarded text wrote shows that text's receipt.
 */
export async function withMessageIntakeProvenance(
  db: Database,
  ref: MessageIntakeEntityRef,
  report: EntityReportOut,
): Promise<EntityReportOut> {
  const intake = await messageIntakeOperatorBlock(db, ref);
  if (!intake) return report;
  return {
    ...report,
    blocks: [...report.blocks, intake.block],
    ...(report.operator
      ? {
          operator: {
            ...report.operator,
            health: worseOperatorHealth(report.operator.health, intake.health),
          },
        }
      : {}),
  };
}

/** A domain without its own deep inspector still shows the texts that wrote it. */
export async function messageIntakeOperatorReport(
  db: Database,
  ref: MessageIntakeEntityRef,
): Promise<EntityReportOut> {
  const intake = await messageIntakeOperatorBlock(db, ref);
  if (!intake) return { blocks: [] };
  return {
    blocks: [intake.block],
    operator: {
      health: intake.health,
      summary:
        intake.health === "ok"
          ? "Written from a forwarded text."
          : "A forwarded text for this record needs review.",
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
