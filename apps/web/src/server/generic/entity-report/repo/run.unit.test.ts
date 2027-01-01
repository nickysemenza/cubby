import type { ReportBlock } from "@cubby/schemas/entity-report";
import {
  productShortcode,
  shortcode,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { proposedImportFix } from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import type { RunDetail } from "~/domains/run/run.contract";
import {
  importPreparedOrdersBlocks,
  liveProgressBlocks,
  runFindingBlocks,
} from "~/domains/run/server/repo/report-run";
import type { RunLiveProgress } from "~/domains/run/server/repo/run-report-types";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";

import { runsHealth, type OperatorRun } from "./operator-baseline";

describe("operator Run health", () => {
  it("keeps a recent failure visible during a retry until a newer Run completes", () => {
    const failure: OperatorRun = {
      shortcode: "RUN-4K7M",
      purpose: "purchase_validation",
      status: "failed",
      failureCode: "fixture_failure",
      diagnostic: null,
      startedAt: "2026-09-20T16:00:00.000Z",
      touchedAt: null,
      durationMs: 3000,
      writes: 0,
    };
    const retry = {
      ...failure,
      shortcode: "RUN-4K7N",
      startedAt: "2026-09-21T16:00:00.000Z",
      status: "running",
      failureCode: null,
      durationMs: null,
    };
    const now = Date.parse(retry.startedAt);
    const unresolved = runsHealth([retry, failure], now);
    expect(unresolved?.health).toBe("error");
    expect(unresolved?.summary).toContain("RUN-4K7N running");
    expect(unresolved?.summary).toContain("RUN-4K7M failed");
    expect(unresolved?.sentryUrl).toContain(failure.shortcode);
    const completed = runsHealth(
      [{ ...retry, status: "completed" }, failure],
      now,
    );
    expect(completed?.health).toBe("ok");
    expect(completed?.sentryUrl).toBeNull();
  });
});

const RUN_ID = shortcode("RUN-4K7M");
const FINDING_ID = "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91";

describe("Run live execution report", () => {
  it.each([
    {
      status: "running",
      state: "working",
      error: null,
      id: "cancel",
      label: "End current work",
      tone: "destructive",
    },
    {
      status: "failed",
      state: "cancelled",
      error: "Provider returned HTTP 502",
      id: "retry",
      label: "Start another attempt",
      tone: "primary",
    },
  ] as const)("publishes the $status execution and its command", (fixture) => {
    const { status, state, error, id, label, tone } = fixture;
    const progress: RunLiveProgress = {
      status,
      workProgress: null,
      progress: [],
      discovery: null,
      workflow: {
        purpose: "mail_discovery",
        attempt: 1,
        instanceId: "run:synthetic",
        instance: { state, error },
      },
    };
    const blocks = liveProgressBlocks(RUN_ID, progress, [
      { id, label, tone, description: label, confirm: false, revision: "v1" },
    ]);
    const execution = blocks
      .flatMap((block) => (block.kind === "records" ? block.rows : []))
      .find((row) => row.key === "workflow");
    expect(execution?.commands).toMatchObject([
      {
        id,
        label,
        request: {
          kind: "operation",
          operation: "run.command",
          body: { runId: RUN_ID, command: id, revision: "v1" },
        },
      },
    ]);
    expect(
      execution?.lines?.filter((line) => line.tone === "destructive"),
    ).toEqual(error ? [{ text: error, tone: "destructive" }] : []);
  });
});

const baseRun: RunDetail = {
  publicId: RUN_ID,
  status: "completed",
  purpose: "purchase_validation",
  trigger: "manual",
  startedAt: "2026-09-20T16:00:00.000Z",
  endedAt: "2026-09-20T16:03:00.000Z",
  ordersSeen: 3,
  imported: 1,
  updated: 1,
  skipped: 1,
  failureCode: null,
  notes: null,
  retirementReason: null,
  parentRunId: null,
  cause: null,
  attempt: null,
  predecessorRunPublicId: null,
  successorRunPublicId: null,
  restartInputs: null,
  coordinatorModel: "test-model",
  skillRevision: null,
  runtimeRevision: null,
  agentModelMs: 0,
  source: { kind: "vendor export", vendorName: "Fixture vendor" },
  actor: { name: "Fixture member", ledgerParty: null },
  controllingMembers: [],
  health: syntheticEndedRunHealth,
  controlHistory: [],
  vendorAccount: { id: "account-1", label: "Fixture vendor" },
  affectedPurchases: [],
  reportedWork: [],
  operations: [],
  preparedOrders: [],
  targets: [],
  dispatch: {
    eventId: "event-1",
    state: "started",
    error: null,
    coordinatorStartedAt: "2026-09-20T16:00:01.000Z",
  },
  progress: [],
  latestProgress: null,
};

const run = (overrides: Partial<RunDetail> = {}): RunDetail => ({
  ...baseRun,
  ...overrides,
});

type Records = Extract<ReportBlock, { kind: "records" }>;

/** The records block with `title` (or the first untitled one). */
const recordsOf = (blocks: ReportBlock[], title?: string): Records => {
  const found = blocks.find(
    (block): block is Records =>
      block.kind === "records" && block.title === title,
  );
  if (!found) throw new Error(`no records block ${title ?? "(untitled)"}`);
  return found;
};

describe("import report blocks", () => {
  describe("findings", () => {
    const finding = {
      id: FINDING_ID,
      kind: "wrong_product",
      summary: "Line 2 matched the wrong Product.",
      target: { entity: "purchase", id: shortcode("PUR-2A3B") },
      status: "open",
      proposedFix: null,
      autoApplied: false,
      probability: 0.8,
      createdAt: "2026-09-20T16:02:00.000Z",
      expiresAt: null,
    } satisfies RunDetail["reportedWork"][number];
    const firstRow = (findings: RunDetail["reportedWork"]) =>
      recordsOf(runFindingBlocks(findings)).rows[0];
    const purchaseId = parseEntityId(
      "purchase",
      "0e6c4a7a-3e61-4d53-b8d7-8a2f3b6a1c11",
    );

    const candidate = {
      orderId: "SYNTHETIC-ORDER",
      orderedAt: "2026-09-19T12:00:00.000Z",
      merchant: "Fixture vendor",
      currency: "USD",
      printedGrandTotal: 12.5,
      lines: [{ title: "Synthetic part", amount: 12.5 }],
      payments: [],
    };
    const source = {
      kind: "receipt_photo",
      externalKey: "synthetic-receipt",
      checksum: "a".repeat(64),
    };
    const fix = (review?: unknown) =>
      proposedImportFix.parse({
        kind: "reconcile_source_order",
        purchaseId,
        source,
        orderKey: "synthetic-order",
        acceptedChecksum: null,
        proposedExtraction: { status: "ready", candidate },
        reviewedFingerprint: "e".repeat(64),
        review,
      });
    const reviewed = fix({
      reviewedFingerprint: "f".repeat(64),
      resolution: { kind: "attach_only", lines: [] },
      source,
      orderKey: "synthetic-order",
      accepted: null,
      proposed: {
        checksum: source.checksum,
        extraction: { status: "ready", candidate },
      },
      spend: { before: 12.5, after: 12.5, delta: 0 },
      expenses: [],
      payments: [],
      proposedPayments: [],
      allocationTotal: 12.5,
      allocations: [],
      originalAttributions: [],
      attributions: [],
    });

    it("keeps expired finding history dismissible without offering apply", () => {
      const row = firstRow([
        {
          ...finding,
          expiresAt: "2000-01-01T00:00:00.000Z",
          proposedFix: reviewed,
        },
      ]);
      expect(row?.key).toBe(FINDING_ID);
      expect(row?.commands?.map((action) => action.request)).toEqual([
        {
          kind: "operation",
          operation: "purchaseImport.reviewImportEvidence",
          body: { id: FINDING_ID, action: "dismiss" },
        },
      ]);
    });

    it("offers apply for a fix, carrying the fingerprint the person was shown", () => {
      const row = firstRow([{ ...finding, proposedFix: reviewed }]);
      const apply = row?.commands?.find((action) =>
        action.id.endsWith("apply"),
      );
      expect(apply?.request).toEqual({
        kind: "operation",
        operation: "purchaseImport.reviewImportEvidence",
        body: {
          id: FINDING_ID,
          action: "apply",
          reviewedFingerprint: "f".repeat(64),
        },
      });
      expect(row?.lines?.map((l) => l.text)).toContain(
        "Recorded spend $12.50 → $12.50",
      );
    });

    it("withholds apply from a replacement the server has not reviewed", () => {
      expect(
        firstRow([{ ...finding, proposedFix: fix() }])?.commands?.map(
          (a) => a.id,
        ),
      ).toEqual([`${FINDING_ID}:dismiss`]);
    });
  });
});

describe("prepared orders", () => {
  // Failure modes this guards: a single exact match silently chosen for the person (identity
  // is explicit); two exact matches shown without the conflict; a committed or stopped run still
  // offering Approve; a resolution sent against the wrong order or batch; a commit with no confirmation.
  type Prepared = RunDetail["preparedOrders"][number];
  const candidate = (
    productId: string,
    name: string,
    exactIdentifierMatch: boolean,
  ) => ({
    productId: productShortcode.parse(productId),
    name,
    brandName: "Fixture maker",
    model: null,
    exactIdentifierMatch,
    exactNameMatch: false,
  });
  const line = (
    stableLineId: string,
    overrides: Partial<Prepared["lines"][number]> = {},
  ): Prepared["lines"][number] => ({
    stableLineId,
    title: `Item ${stableLineId}`,
    amount: 12.5,
    identifiers: { sku: `SKU-${stableLineId}` },
    candidates: [],
    requiresProductResolution: true,
    ...overrides,
  });
  const order = (
    stableOrderId: string,
    lines: Prepared["lines"],
    overrides: Partial<Prepared> = {},
  ): Prepared => ({
    stableOrderId,
    prepareOperationId: "prepare-1",
    itemOperationId: `item-${stableOrderId}`,
    sourceKind: "retailer",
    externalKey: `ORDER-${stableOrderId}`,
    preparedAt: "2026-09-20T16:00:00.000Z",
    lineCount: lines.length,
    committed: false,
    lines,
    ...overrides,
  });
  const reviewing = (preparedOrders: Prepared[], overrides = {}) =>
    run({
      purpose: "file_import",
      status: "running",
      preparedOrders,
      ...overrides,
    });

  it("asks for an explicit decision on every Product line and preselects none", () => {
    const blocks = importPreparedOrdersBlocks(
      reviewing([
        order("o1", [
          // One exact match is a suggestion only: identity is never chosen for the person.
          line("l1", {
            candidates: [candidate("PRD-4K7M", "Exact thing", true)],
          }),
          line("l2"),
        ]),
      ]),
    );
    const rows = recordsOf(blocks).rows;
    expect(rows.map((row) => row.title)).toEqual([
      "retailer · ORDER-o1",
      "Item l1",
      "Item l2",
    ]);
    const choice = rows[1]?.choice;
    expect(choice).toMatchObject({
      id: "o1/l1",
      label: "Product decision for Item l1",
      required: true,
    });
    expect(choice?.options.map((option) => option.id)).toEqual([
      "existing",
      "new",
      "unresolved",
      "expense_only",
    ]);
    expect(choice?.options[0]?.pick).toEqual({
      entity: "product" as const,
      label: "Product for Item l1",
    });
    expect(choice?.options[2]?.text?.label).toBe(
      "Reason for leaving Item l1 unresolved",
    );
    expect(choice?.suggestions).toEqual([
      {
        optionId: "existing",
        entity: "product" as const,
        id: "PRD-4K7M",
        name: "Exact thing",
        label: "Use Exact thing",
        subtitle: "Fixture maker",
        badges: ["Exact identifier"],
      },
    ]);
    expect(JSON.stringify(choice)).not.toMatch(/"(selected|default|initial)"/);
    expect(rows[1]?.trailing).toBe("$12.50");
    expect(rows[1]?.lines?.map((entry) => entry.text)).toContain("sku: SKU-l1");
  });

  it("warns when several candidates match exactly", () => {
    const [block] = importPreparedOrdersBlocks(
      reviewing([
        order("o1", [
          line("l1", {
            candidates: [
              candidate("PRD-4K7M", "First", true),
              candidate("PRD-8H2N", "Second", true),
            ],
          }),
        ]),
      ]),
    );
    const only = block?.kind === "records" ? block.rows[1] : undefined;
    expect(only?.lines).toContainEqual({
      text: "Conflicting exact matches. Choose the Product to use.",
      tone: "warning",
    });
  });

  it("builds the approve command from the batch it belongs to, with a confirmation", () => {
    const blocks = importPreparedOrdersBlocks(
      reviewing([
        order("o1", [
          line("l1"),
          line("l2", { requiresProductResolution: false }),
        ]),
        order("o2", [line("l1")]),
        order("o3", [line("l1")], { prepareOperationId: "prepare-2" }),
      ]),
    );
    const batches = blocks.filter((block) => block.kind === "records");
    expect(batches).toHaveLength(2);
    const [first, second] = batches.map((block) => block.form);
    expect(first?.command).toMatchObject({
      label: "Approve and import",
      prominent: true,
      request: {
        kind: "commit-prepared",
        runId: RUN_ID,
        prepareOperationId: "prepare-1",
        tradeChoiceId: "trade",
        // The same stable line id in two orders stays two decisions.
        lines: [
          { choiceId: "o1/l1", stableOrderId: "o1", stableLineId: "l1" },
          { choiceId: "o2/l1", stableOrderId: "o2", stableLineId: "l1" },
        ],
      },
    });
    expect(first?.command.confirm).toMatch(/2 prepared orders/);
    expect(first?.command.confirm).toMatch(/Inventory is not changed/);
    expect(second?.command.request).toMatchObject({
      prepareOperationId: "prepare-2",
      lines: [{ choiceId: "o3/l1", stableOrderId: "o3", stableLineId: "l1" }],
    });
    expect(first?.choices).toHaveLength(1);
    expect(first?.choices[0]?.options.map((option) => option.id)).toContain(
      "other",
    );
    expect(first?.choices[0]).toMatchObject({
      id: "trade",
      label: "Trade for imported expenses",
      required: true,
    });
    expect(first).toMatchObject({
      noun: "Product decision",
      disabledReason: null,
      doneText:
        "Submission recorded. Check the order results for conflicts or missing evidence.",
    });
  });

  it.each([
    [
      "a committed batch",
      { committed: true },
      {},
      "Submission recorded. Check the order results for conflicts or missing evidence.",
    ],
    [
      "a stopped run",
      {},
      { status: "completed" as const },
      "Prepared orders can be approved only while their import run is running.",
    ],
  ])(
    "offers no choices for %s and says why",
    (_name, orderChange, runChange, reason) => {
      const blocks = importPreparedOrdersBlocks(
        reviewing([order("o1", [line("l1")], orderChange)], runChange),
      );
      const block = recordsOf(blocks);
      expect(block.rows.every((row) => row.choice === undefined)).toBe(true);
      expect(block.form?.disabledReason).toBe(reason);
      expect(block.form?.choices).toEqual([]);
    },
  );
});
