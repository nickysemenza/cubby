import type { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import type { runStatus } from "@cubby/schemas/run-fields";
import type {
  RunStepError,
  RunStepMeta,
  RunStepState,
} from "@cubby/schemas/run-step";
import type { RunWorkProgress } from "@cubby/schemas/run-work-progress";
import type { z } from "zod";

type MailDiscoveryProgress = z.output<typeof mailboxDiscoveryProgress>;
type RunStatus = z.output<typeof runStatus>;

export type RunWorkflowSnapshot = {
  purpose: string;
  attempt: number;
  instanceId: string;
  instance: {
    state: "done" | "cancelled" | "waiting" | "working";
    error: string | null;
  };
};

export type RunLiveProgress = {
  status: RunStatus;
  workProgress: RunWorkProgress | null;
  progress: Array<{
    id: string;
    phase: string;
    detail: string | null;
    createdAt: string;
    ageSeconds: number;
  }>;
  discovery: {
    pagesDone: MailDiscoveryProgress["pagesDone"];
    saved: MailDiscoveryProgress["saved"];
    deleted: MailDiscoveryProgress["deleted"];
    excluded: MailDiscoveryProgress["excluded"];
    unrelated: MailDiscoveryProgress["unrelated"];
    events: MailDiscoveryProgress["events"];
    droppedEvents: MailDiscoveryProgress["droppedEvents"];
    routine: boolean;
  } | null;
  workflow: RunWorkflowSnapshot | null;
};

export type RunStepReportRow = {
  key: string;
  label: string;
  state: RunStepState;
  found: number;
  done: number;
  failed: number;
  skipped: number;
  pages: number;
  left: number | null;
  pausedReason: string | null;
  pausedUntil: Date | null;
  errors: RunStepError[];
  meta: RunStepMeta | null;
  startedAt: Date | null;
  endedAt: Date | null;
};
