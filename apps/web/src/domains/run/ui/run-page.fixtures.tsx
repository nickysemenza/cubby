import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { EntityReportOut, ReportSlot } from "@cubby/schemas/entity-report";
import { runShortcode } from "@cubby/schemas/identifiers";
import type { RunHealth } from "@cubby/schemas/run-health";
import { testShortcode } from "@cubby/schemas/testing";
import { useQueryClient } from "@tanstack/react-query";
import { vi } from "vite-plus/test";

import { installFeatures } from "~/domains/registry";
import type { RunDetail } from "~/domains/run/run.contract";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { testDetailPresentation } from "~/entity/entity-detail/page/detail-presentation.fixtures";
import { RecordPageBody } from "~/entity/entity-detail/page/record-page-body";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";

import { RunDetailActions } from "./detail-actions";

/** Loads every feature's sections and renderers, as the app does. */
export async function loadRunPage() {
  installFeatures();
  await ensureAllEntityWebPlugins();
}

const NOW = Date.now();
export const at = (seconds: number) =>
  new Date(NOW + seconds * 1000).toISOString();

export const activeHealth: RunHealth = {
  ...syntheticEndedRunHealth,
  verdict: "held",
  waitingOn: {
    cause: "rate_limit",
    until: at(45),
    detail: "Vendor rate limit",
  },
  heartbeatAgeS: 14,
  lastProgressAgeS: 20,
  lease: { executor: "purchase-worker", deadline: at(60), expired: false },
  nextWakeAt: at(45),
  wakeSource: "cron",
  cost: {
    micros: 125_000,
    tokensIn: 45_000,
    tokensOut: 1_200,
    byTier: { standard: 125_000, flex: 0 },
  },
  phases: [
    {
      phase: "fetch_evidence",
      label: "fetch_evidence",
      startedAt: at(-180),
      endedAt: at(-60),
      durationMs: 120_000,
      state: "ended",
      waitCause: null,
    },
    {
      phase: "reconcile",
      label: "reconcile",
      startedAt: at(-60),
      endedAt: null,
      durationMs: null,
      state: "held",
      waitCause: "rate_limit",
    },
  ],
  debug: {
    ...syntheticEndedRunHealth.debug,
    passes: [
      {
        name: "reconcile-pass",
        key: "pass-1",
        stage: "waiting",
        attempts: 1,
        maxAttempts: 3,
        waitCause: "rate_limit",
        availableAt: at(45),
        claimToken: null,
        claimDeadline: null,
        lastError: null,
        cursor: { page: 2 },
        durationHistory: [
          { at: at(-90), ms: 1_200 },
          { at: at(-30), ms: 1_800 },
        ],
      },
    ],
  },
};

export const runId = runShortcode.parse(testShortcode("run", "console-run"));
const purchaseId = testShortcode("purchase", "console-pur");

export function makeRunDetail(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    publicId: runId,
    purpose: "mail_import",
    status: "running",
    trigger: "manual",
    cause: "member_request",
    startedAt: at(-180),
    endedAt: null,
    attempt: 1,
    parentRunId: null,
    predecessorRunPublicId: null,
    successorRunPublicId: null,
    failureCode: null,
    notes: null,
    retirementReason: null,
    ordersSeen: 2,
    imported: 1,
    updated: 0,
    skipped: 0,
    coordinatorModel: "synthetic/model",
    skillRevision: "purchase-import@1",
    runtimeRevision: "pi-durable@1",
    agentModelMs: 2_300,
    restartInputs: null,
    source: { kind: "mail", vendorName: "Synthetic Store" },
    actor: { name: "Alex Morgan", ledgerParty: null },
    vendorAccount: null,
    affectedPurchases: [
      {
        shortcode: purchaseId,
        displayName: "Synthetic Store Order",
        orderId: "SYN-1001",
      },
    ],
    reportedWork: [],
    controllingMembers: [],
    health: activeHealth,
    controlHistory: [],
    operations: [],
    preparedOrders: [],
    targets: [],
    dispatch: {
      eventId: "evt-1",
      state: "started",
      error: null,
      coordinatorStartedAt: at(-175),
    },
    progress: [],
    latestProgress: null,
    availableCommands: [],
    ...overrides,
  };
}

/** An agent the test drives: its stream, its snapshots and member decisions. */
export function syntheticAgent(id: string) {
  const encoder = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const reads: Array<(body: unknown, status?: number) => void> = [];
  let answerRead: (() => unknown) | undefined;
  const decisions: Array<(response: Response | Error) => void> = [];
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes(`/runs/${id}/agent/stream`))
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            streams.push(controller);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (init?.method === "POST")
      return new Promise<Response>((resolve, reject) => {
        decisions.push((outcome) =>
          outcome instanceof Error ? reject(outcome) : resolve(outcome),
        );
      });
    if (answerRead) return Response.json(answerRead());
    return new Promise<Response>((resolve) => {
      reads.push((body, status = 200) =>
        resolve(Response.json(body, { status })),
      );
    });
  });
  return {
    streams,
    reads,
    decisions,
    /** Answers every later snapshot read at once. */
    answerReadsWith: (answer: () => unknown) => {
      answerRead = answer;
    },
    push: (value: unknown) =>
      streams
        .at(-1)!
        .enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`)),
    end: () => streams.at(-1)!.close(),
  };
}

export const agentSnapshot = (
  text: string,
  question: string | null = null,
  status = "running",
) => ({
  status,
  messages: [
    {
      id: "agent-m1",
      role: "assistant",
      purpose: "coordinator",
      display: "12:00",
      createdAt: at(-10),
      parts: [{ type: "text", text }],
    },
  ],
  settlements: [],
  ...(question !== null && {
    browserState: {
      stage: "awaiting_member",
      observationsUsed: 1,
      maxObservations: 10,
      visitedPages: [],
      latestProposal: null,
      pendingIntervention: {
        taskId: "task-1",
        interventionId: question,
        kind: "clarification",
        prompt: `Synthetic question ${question}`,
      },
    },
  }),
});

/** The header record of `run`, as its page reads it. */
export function runPageRecord(run: RunDetail) {
  const record = entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: run.publicId,
    status: run.status,
    purpose: run.purpose,
    availableCommands: run.availableCommands ?? [],
    dispatchError: run.dispatch.error,
    failureCode: run.failureCode,
    endedAt: run.endedAt,
  });
  return { ...record, actions: [] };
}

const ok = (data: unknown) => ({ ok: true as const, data: data as never });

const emptyAiUsage = {
  standardCost: 0,
  chargedCost: 0,
  standardUnpricedCount: 0,
  chargedUnpricedCount: 0,
  savings: 0,
  comparedCalls: 0,
  count: 0,
  tokensByModel: [],
  records: [],
  nextCursor: null,
};

/** The reads a Run page makes around the Run itself, with nothing in them. */
export function emptyRunPageRead(
  operation: string,
  input: unknown,
  reports: Partial<Record<ReportSlot, EntityReportOut>> = {},
) {
  const reportOf = (slot: ReportSlot): EntityReportOut =>
    reports[slot] ?? { blocks: [] };
  switch (operation) {
    case "entity.list":
      return ok({
        items: [],
        selectedFields: (input as { fields?: string[] }).fields ?? [],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 25,
          totalCount: 0,
          sums: {},
        },
      });
    case "run.aiUsage":
      return ok(emptyAiUsage);
    case "entityReport.get":
      return ok(reportOf((input as { slot: ReportSlot }).slot));
    case "entityReport.getMany":
      return ok({
        reports: (input as { slots: ReportSlot[] }).slots.map((slot) => ({
          slot,
          report: reportOf(slot),
        })),
      });
    case "entity.graph":
      return ok({ nodes: [], edges: [], branches: [], truncated: false });
    case "entity.connectedRecordsPreview":
      return ok({ views: [] });
    case "workQueue.forRecord":
      return ok({ items: [] });
    case "auditLog.list":
      return ok({ entries: [] });
    default:
      return ok({});
  }
}

/** The Run page a member opens: header verbs, resolved sections, folds, tabs. */
export function RunPage({ record }: { record: DetailRecordOf<"run"> }) {
  const queryClient = useQueryClient();
  const presented = {
    ...record,
    presentation: testDetailPresentation(queryClient, "run", record, "page"),
  };
  return (
    <>
      <RunDetailActions record={presented} />
      <RecordPageBody
        entity="run"
        record={presented}
        onEdit={null}
        surface="page"
      />
    </>
  );
}
