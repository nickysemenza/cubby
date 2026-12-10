import type {
  OperatorHealth,
  ReportBlock,
  ReportRecordRow,
  ReportRowState,
} from "@cubby/schemas/entity-report";
import type {
  MessageIntakeEntityRef,
  MessageIntakeStatus,
} from "@cubby/schemas/message-intake";

import type { Database } from "~/server/db";

import { receiptsReferencing } from "./receipt-queries";

const STATE: Record<MessageIntakeStatus, ReportRowState> = {
  queued: "running",
  recorded: "done",
  duplicate: "skipped",
  unmatched: "warning",
  ignored: "skipped",
  failed: "failed",
};

const PARSER_LABEL = {
  deterministic: "Parser",
  llm: "Model",
  receipt_fetch: "Receipt page",
} as const;

/**
 * The message intake receipts that wrote or name this record, for its
 * `<entity>.operator` inspector. Null when no forwarded text touched it.
 */
export async function messageIntakeOperatorBlock(
  db: Database,
  ref: MessageIntakeEntityRef,
): Promise<{ block: ReportBlock; health: OperatorHealth } | null> {
  const receipts = await receiptsReferencing(db, ref, 10);
  if (!receipts.length) return null;
  const latest = receipts[0]!;
  const health: OperatorHealth =
    latest.status === "failed" || latest.status === "unmatched"
      ? "warning"
      : "ok";
  return {
    health,
    block: {
      kind: "records",
      key: "operator:message-intake",
      title: "Message intake",
      empty: "No forwarded text touched this record.",
      rows: receipts.map((receipt): ReportRecordRow => ({
        entity: null,
        id: null,
        title: receipt.summary ?? `Text from ${receipt.sender}`,
        trailing: receipt.parserStage
          ? PARSER_LABEL[receipt.parserStage]
          : null,
        at: receipt.receivedAt.toISOString(),
        state: {
          kind: STATE[receipt.status],
          label: receipt.status.replaceAll("_", " "),
        },
        lines: [
          { text: `SMS from ${receipt.sender}`, tone: "muted" },
          ...(receipt.error
            ? [{ text: receipt.error, tone: "destructive" as const }]
            : []),
        ],
      })),
    },
  };
}
