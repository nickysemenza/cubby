import { LIKELY_DUPLICATES_CLUSTER_KEY } from "@cubby/schemas/duplicates";
import {
  parseShortcodeFor,
  imageId as parseImageId,
} from "@cubby/schemas/identifiers";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { recordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { syntheticMailImportRun } from "~/domains/purchase-import/server/service/gmail/execution.fixtures";
import { applyFinancialSettlementAllocation } from "~/domains/purchase-money/server/repo/financial-settlement-allocation";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  needsYouQuestion,
  financialTransaction,
  sourceOrderObservation,
  financialTransactionAllocation,
} from "~/server/db/schema";
import {
  aiAnalysis,
  importPreparedOrder,
  photoRunImage,
  run as runTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import {
  runFinding,
  seedRunFinding,
} from "~/server/testing/run-finding.fixtures";

import {
  callMcpTool,
  kernelRequestContext,
  listMcpTools,
} from "../testing/mcp-test-utils";
import { createMcpServer } from "./server";
import type { ToolArguments } from "./tools/tool-registration";
let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
beforeEach(() => {
  backgroundQueue = captureBackgroundQueue();
});
afterEach(() => backgroundQueue.restore());

describe("MCP catalog", () => {
  const ctx = withTestDb("mcp");

  // Retained model text must survive the real read and MCP serialization,
  // while the internal analysis row remains outside both response encodings.
  it("photo context reads current-source descriptions without internal analysis handles", async () => {
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic photo evidence member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });
    const hash = "a".repeat(64);
    const photo = await createImageFixture(ctx.db, "synthetic-context-photo", {
      status: "UPLOADED",
      sha256: hash,
    });
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values({
        runId: run.id,
        imageId: parseImageId.parse(photo.id),
        position: 0,
        state: "pending",
        targetFingerprint: hash,
      });
    const createdAt = new Date("2026-10-01T00:00:00.000Z");
    const claims = [{ text: "Red", evidenceKind: "visual" as const }];
    const [analysis] = await getDb(ctx.db)
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: photo.id,
        feature: "image-description",
        provider: "synthetic",
        model: "synthetic-description-model",
        promptVersion: "1",
        resultSchemaRevision: 1,
        inputFingerprint: JSON.stringify({ sourceContentHash: hash }),
        result: {
          description: "Synthetic red boot",
          claims,
          cutoutEligibility: "review",
        },
        createdAt,
      })
      .returning({ id: aiAnalysis.id });
    expect(analysis).toBeDefined();
    const result = await callMcpTool(
      createMcpServer(),
      "run_read",
      { action: "run_context", input: { runId: run.publicId } },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(result.isError).not.toBe(true);
    const output = z
      .object({
        images: z.array(
          z.object({
            id: z.string(),
            description: z.string(),
          }),
        ),
      })
      .parse(result.structuredContent);
    expect(output.images).toHaveLength(1);
    expect(output.images[0]).toEqual({
      id: photo.shortcode,
      description: "Synthetic red boot",
    });
    expect(JSON.stringify(result)).not.toContain(analysis!.id);
  });

  // Graph nodes span the root and every branch while pageSize pages each
  // branch, so cutting nodes to pageSize dropped referenced records.
  it("pages a graph branch by cursor without dropping the nodes it references", async () => {
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic graph pantry staple" }),
      ctx.actor,
    );
    for (const index of [1, 2, 3]) {
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: `Synthetic graph shelf ${index}` }),
        ctx.actor,
      );
      await createInventoryFixture(
        ctx.db,
        {
          productId: product.id,
          locationId: location.id,
          amount: { value: index, unit: "each" },
        },
        ctx.actor,
      );
    }
    const page = z.object({
      nodes: z.array(z.object({ entityId: z.string() })),
      branches: z.array(
        z.object({ items: z.array(z.object({ entityId: z.string() })) }),
      ),
      nextCursor: z.string().nullable(),
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const read = async (cursor?: string) => {
      const result = await callMcpTool(
        createMcpServer(),
        "entity_graph_read",
        {
          action: "graph",
          input: {
            roots: [{ entity: "product", id: product.id }],
            relationshipKeys: ["inventory"],
            pageSize: 2,
            ...(cursor && { cursor }),
          },
        },
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
      expect(result.isError).not.toBe(true);
      return page.parse(result.structuredContent);
    };
    const seen: string[] = [];
    let cursor: string | undefined;
    for (const expected of [2, 1]) {
      const current = await read(cursor);
      const items = current.branches.flatMap((branch) => branch.items);
      expect(items).toHaveLength(expected);
      const nodes = new Set(current.nodes.map((node) => node.entityId));
      for (const item of items) expect(nodes).toContain(item.entityId);
      seen.push(...items.map((item) => item.entityId));
      cursor = current.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(new Set(seen).size).toBe(3);
  });

  // A dry run of an existing collection once scheduled automatic financial work.
  // The public operation boundary, unlike a repository-only test, owns that intent.
  it("keeps dry runs and unchanged evidence replays free of financial Jobs", async () => {
    const input = recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        fingerprint: "synthetic-pure-replay",
        label: "Synthetic collection",
        rowCountDeclared: 1,
      },
      rows: [
        {
          accountDescriptor: "Synthetic account",
          statementDate: "2026-09-01",
          providerAmount: -12,
          rawDescription: "SYNTHETIC PURE REPLAY",
          rowPosition: 1,
        },
      ],
    });
    await recordSourceTransactionRecords(ctx.db, input, ctx.actor);
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const snapshot = async () => ({
      db: await getDb(ctx.db).execute(
        sql`
      SELECT (SELECT count(*) FROM "Run") AS runs,
        (SELECT coalesce(sum("costMinor"),0) FROM "Expense" WHERE "deletedAt" IS NULL) AS money
    `,
        "objects",
      ),
      jobs: [...backgroundQueue.messages],
    });
    const before = await snapshot();
    for (const dryRun of [true, false]) {
      const response = await callMcpTool(
        createMcpServer(),
        "finance",
        { action: "record", input: { ...input, dryRun } },
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
      expect(response.isError).not.toBe(true);
      expect(await snapshot()).toEqual(before);
    }
  });

  it("allows a delegated Mail coordinator to read household entity kinds", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Catalog kinds member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId: "catalog-kinds@example.com",
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const read = (entity: string) =>
      callMcpTool(
        createMcpServer(),
        "entity_read",
        { action: "list", input: { entity } },
        kernelRequestContext(kernel),
        {
          entityKernel: kernel,
          purchaseAgent: { runId, grantId: "catalog-kinds-grant" },
        },
      );
    const recipe = await read("recipe");
    expect(recipe.isError).not.toBe(true);
    expect((await read("purchase")).isError).not.toBe(true);
  });

  it("returns input-schema recovery for a delegated shipment write missing its execution envelope", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic envelope member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId: "envelope@example.com",
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    // The action input itself is valid, so this exercises the missing envelope after admission.
    const input = recordShipmentEvidenceInput.parse({
      source: {
        kind: "tracking_page",
        url: "https://example.com/tracking",
        externalKey: "synthetic-package",
        capturedAt: "2026-06-06T09:00:00Z",
        content: "Synthetic tracking evidence",
      },
      purchaseId: null,
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: "synthetic-package",
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: "Synthetic Carrier",
          trackingNumber: "SYNTHETIC-123",
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: "synthetic-scan",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "instant", value: "2026-06-03T09:00:00Z" },
              rawStatus: "Synthetic pickup",
              location: null,
              carrierId: null,
              carrierName: "Synthetic Carrier",
              trackingNumber: "SYNTHETIC-123",
            },
          ],
        },
      ],
    });
    const result = await callMcpTool(
      createMcpServer(),
      "shipments",
      { action: "record", input },
      kernelRequestContext(kernel),
      {
        entityKernel: kernel,
        purchaseAgent: { runId, grantId: "synthetic-envelope-grant" },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta).toMatchObject({
      "cubby/error": {
        code: "BAD_REQUEST",
        reason: "INVALID_INPUT",
        issues: [{ path: ["_runExecution"] }],
      },
    });
    expect(JSON.stringify(result.content)).not.toContain("input_schema");
  });

  it("refuses purchase_import.commit from a photo inventory run", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Catalog gate member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const commit = await callMcpTool(
      createMcpServer(),
      "purchase_import",
      {
        action: "commit",
        input: { prepareOperationId: "prepare:catalog-order", resolutions: [] },
        _runExecution: { runId: run.id, operationId: "commit:catalog-order" },
      },
      kernelRequestContext(kernel),
      {
        entityKernel: kernel,
        purchaseAgent: { runId: run.id, grantId: "catalog-grant" },
      },
    );
    expect(commit.isError).toBe(true);
    expect(JSON.stringify(commit.content)).not.toContain("inputSchema");
    expect(JSON.stringify(commit.content)).toContain(
      "forbids commit_purchase_import",
    );
    const malformed = await callMcpTool(
      createMcpServer(),
      "purchase_import",
      { action: "prepare", input: { orders: [{}] } },
      kernelRequestContext(kernel),
      {
        entityKernel: kernel,
        purchaseAgent: { runId: run.id, grantId: "catalog-grant" },
      },
    );
    expect(malformed.isError).toBe(true);
    expect(JSON.stringify(malformed.content)).not.toContain("inputSchema");
    // Discovery and execution use the same generated actions.
    const described = await callMcpTool(
      createMcpServer(),
      "purchase_import",
      { action: "describe", input: { actions: ["commit"] } },
      kernelRequestContext(kernel),
      {
        entityKernel: kernel,
        purchaseAgent: { runId: run.id, grantId: "catalog-grant" },
      },
    );
    expect(described.structuredContent).toMatchObject({
      actions: [{ action: "commit" }],
    });
  });

  async function liveMailClaim(
    orderImportHold?: string,
    marketplaceMail?: {
      orderId: string;
      bodyText: string;
      ownSite: boolean;
      /** The index found no order number, and the claim differs in these. */
      unindexed?: { content?: object; read?: object; known?: object };
    },
  ) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const posting = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      proofTier: "inferred",
      merchant: "Synthetic claims shop",
      amount: 400n,
      postedDate: "2026-09-02",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic claims shop",
    });
    const orderId = "SYN-4091";
    const target = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId,
      date: "2026-09-02",
      statedTotal: 400n,
      purchaserOverrideId: party.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: target.id,
      name: "Synthetic item",
      costType: "materials",
      date: "2026-09-02",
      lineKind: "principal",
      cost: 400n,
    });
    const mailboxId = "synthetic-claims";
    const source = {
      mailboxId,
      messageId: "synthetic-offer",
      checksum: "a".repeat(64),
    };
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId,
    });
    const retained = await retainedMailFixture(ctx.db, {
      ...source,
      ledgerPartyId: party.id,
      bodyText: marketplaceMail?.bodyText,
    });
    await getDb(ctx.db)
      .update(email)
      .set({
        runId,
        status: "researching",
        ...(marketplaceMail?.unindexed && {
          orderKeys: [],
          trackingKeys: [],
          mailKeysChecksum: source.checksum,
        }),
      })
      .where(eq(email.messageId, source.messageId));
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const generation = crypto.randomUUID();
    await getDb(ctx.db)
      .update(runTable)
      .set({
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: retained.id, checksum: source.checksum }],
        },
        dispatchEventId: generation,
        status: "running",
        ledgerPartyId: party.id,
      })
      .where(eq(runTable.id, runId));
    await insertOperation(getDb(ctx.db), {
      runId,
      operationId: "synthetic-claim",
      kind: "claim_next_work",
      inputFingerprint: "synthetic",
      state: "completed",
      result: {
        kind: "email",
        email: source,
        ...(orderImportHold && { orderImportHold }),
        ...(marketplaceMail && {
          read: {
            checksum: source.checksum,
            boundToRun: true,
            attachments: [],
            ...marketplaceMail.unindexed?.read,
            content: {
              snippet: null,
              bodyText: marketplaceMail.bodyText,
              bodyHtml: null,
              htmlBytes: null,
              nextByteOffset: null,
              compacted: false,
              truncated: false,
              bodyShortened: false,
              headersOmitted: false,
              linksOmitted: 0,
              imagesOmitted: 0,
              structuredDataOmitted: 0,
              ...marketplaceMail.unindexed?.content,
            },
          },
        }),
        known: marketplaceMail
          ? {
              senderVendor: {
                id: vendor.shortcode,
                name: "Synthetic claims shop",
                ...(marketplaceMail.ownSite && { ownSite: true }),
              },
              orderIds: marketplaceMail.unindexed
                ? []
                : [marketplaceMail.orderId],
              purchases: [
                {
                  id: target.shortcode,
                  basis: "order_id",
                  orderId,
                  vendorId: vendor.shortcode,
                },
              ],
              ...marketplaceMail.unindexed?.known,
            }
          : {
              // A stale claim hint must never authorize a thread-only target.
              linkablePurchaseIds: ["PUR-ABCD"],
              senderVendor: { id: "VEN-ABCD", name: "Synthetic shop" },
              orderIds: ["ORDER-1"],
              purchases: [
                { id: "PUR-ABCD", basis: "thread", orderId: null },
                {
                  id: "PUR-BCDE",
                  basis: "order_id",
                  orderId: "ORDER-1",
                  vendorId: "VEN-ABCD",
                },
              ],
            },
      },
    });
    const context = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const actorContext = {
      ...context.actorContext,
      channel: "mcp" as const,
      agentId: "pi:synthetic-model",
      runId,
    };
    const principal = { ...context, actorContext };
    const passToken = crypto.randomUUID();
    const extra = {
      purchaseAgent: { runId, grantId: grant!.id, generation, passToken },
    };
    const call = async (
      tool: string,
      action: string,
      args: AgentToolArguments,
    ) =>
      callMcpTool(
        createMcpServer(),
        tool,
        {
          action,
          input: args,
          _runExecution: {
            runId,
            operationId: crypto.randomUUID(),
            generation,
          },
        },
        principal,
        extra,
      );
    return {
      call,
      source,
      posting,
      party,
      vendor,
      target,
      orderId,
      runId,
    };
  }

  it("refuses an import from a claim that allows only a link", async () => {
    const hold = "Synthetic link-only hold.";
    const { call, source, vendor, orderId } = await liveMailClaim(hold);
    const order = {
      itemOperationId: "synthetic-order",
      stableOrderId: "synthetic-order",
      evidenceChecksum: source.checksum,
      extractionRevision: "synthetic",
      lineIds: ["synthetic-line"],
      vendorId: vendor.shortcode,
      source: {
        kind: "mail_message",
        externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
        checksum: source.checksum,
      },
      extraction: {
        status: "ready",
        candidate: {
          orderId,
          orderedAt: "2026-09-02",
          merchant: vendor.name,
          currency: "USD",
          printedGrandTotal: 5,
          lines: [
            { title: "Synthetic item", amount: 5, lineKind: "principal" },
          ],
          payments: [],
        },
      },
    };
    for (const [action, input] of [
      ["prepare", { orders: [order] }],
      ["commit", { prepareOperationId: "synthetic-prepare", resolutions: [] }],
    ] satisfies [string, AgentToolArguments][])
      expect(
        JSON.stringify(await call("purchase_import", action, input)),
      ).toContain(hold);
  });

  it.each<
    [string, { content?: object; read?: object; known?: object }, boolean]
  >([
    ["a complete claim", {}, true],
    [
      "a first page",
      { content: { truncated: true, nextByteOffset: 40 } },
      false,
    ],
    ["a shortened body", { content: { bodyShortened: true } }, false],
    ["omitted links", { content: { linksOmitted: 1 } }, false],
    [
      "an older claim that never said",
      { read: { boundToRun: undefined } },
      false,
    ],
    ["another checksum", { read: { checksum: "b".repeat(64) } }, false],
    ["an attachment", { read: { attachments: [{}] } }, false],
    ["an original attachment", { read: { originalAttachment: {} } }, false],
    [
      "a pending question",
      { known: { pendingQuestion: "purchase_link" } },
      false,
    ],
  ])("takes a cited order number only from %s", async (_, unindexed, taken) => {
    const orderId = "SYN-1001";
    const bodyText = `Your purchase ${orderId}\nPaper lantern $8.00\nTotal $8.00`;
    const { call, source, vendor, target } = await liveMailClaim(undefined, {
      orderId,
      ownSite: true,
      bodyText,
      unindexed,
    });
    const prepare = (targetPurchaseId?: string) =>
      call("purchase_import", "prepare", {
        orders: [
          {
            itemOperationId: "synthetic-cited-order",
            stableOrderId: "synthetic-cited-order",
            evidenceChecksum: source.checksum,
            extractionRevision: "synthetic",
            lineIds: ["synthetic-line"],
            vendorId: vendor.shortcode,
            targetPurchaseId,
            source: {
              kind: "mail_message",
              externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
              checksum: source.checksum,
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId,
                orderedAt: null,
                merchant: "Synthetic claims shop",
                currency: "USD",
                printedGrandTotal: 8,
                lines: [
                  { title: "Paper lantern", amount: 8, lineKind: "principal" },
                ],
                payments: [],
                sourceReferences: {
                  orderId: `Your purchase ${orderId}`,
                  orderedAt: null,
                  printedGrandTotal: "Total $8.00",
                  lines: ["Paper lantern $8.00"],
                  payments: [],
                },
              },
            },
          },
        ],
      });
    // Past the check, prepare asks a model that this harness does not have.
    expect(JSON.stringify(await prepare())).toContain(
      taken
        ? "AI_GATEWAY_UNAVAILABLE"
        : `orderId ${orderId} is not proven by this Email`,
    );
    expect(JSON.stringify(await prepare(target.shortcode))).toContain(
      "is not proven by",
    );
  });

  it.each([
    ["with", { printedOrderId: "SYN-4091" }, true],
    ["without", {}, false],
  ])(
    "links, and never imports, to the order of a claim %s a printed number",
    async (_, known, linked) => {
      const { call, source, vendor, target } = await liveMailClaim(undefined, {
        orderId: "SYN-4091",
        ownSite: true,
        bodyText: "Paper lantern SYN-4091",
        unindexed: { known },
      });
      const prepared = await call("purchase_import", "prepare", {
        orders: [
          {
            itemOperationId: "synthetic-printed-order",
            stableOrderId: "synthetic-printed-order",
            evidenceChecksum: source.checksum,
            extractionRevision: "synthetic",
            lineIds: ["synthetic-line"],
            vendorId: vendor.shortcode,
            targetPurchaseId: target.shortcode,
            source: {
              kind: "mail_message",
              externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
              checksum: source.checksum,
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: null,
                orderedAt: null,
                merchant: "Synthetic claims shop",
                currency: "USD",
                printedGrandTotal: null,
                lines: [
                  { title: "Paper lantern", amount: 8, lineKind: "principal" },
                ],
                payments: [],
              },
            },
          },
        ],
      });
      expect(JSON.stringify(prepared)).toContain(
        `targetPurchaseId ${target.shortcode} is not proven`,
      );
      const resolved = await call("purchase_import", "mail_resolve", {
        ...source,
        disposition: {
          kind: "linked",
          purchaseIds: [target.shortcode],
          event: "delivered",
        },
      });
      // Past the check, the link asks a model that this harness does not have.
      expect(JSON.stringify(resolved)).toContain(
        linked ? "AI_GATEWAY_UNAVAILABLE" : "is not an eligible Purchase",
      );
    },
  );

  it("says why it refuses an order whose cited number a Purchase already has", async () => {
    const orderId = "SYN-4091";
    const { call, source, vendor, target, runId } = await liveMailClaim(
      undefined,
      {
        orderId,
        ownSite: true,
        bodyText: `Your purchase ${orderId}\nTotal $4.00`,
        unindexed: {},
      },
    );
    await getDb(ctx.db)
      .insert(importPreparedOrder)
      .values({
        runId,
        vendorId: vendor.id,
        targetPurchaseId: target.id,
        prepareOperationId: "synthetic-prepare",
        itemOperationId: "synthetic-item",
        stableOrderId: "synthetic-order",
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:${source.mailboxId}:${source.messageId}`,
        sourceChecksum: source.checksum,
        evidenceChecksum: source.checksum,
        extractionRevision: "synthetic",
        extraction: {},
        targetFingerprint: "synthetic",
        evidenceFingerprint: "synthetic",
      });
    const refused = await call("purchase_import", "commit", {
      prepareOperationId: "synthetic-prepare",
      resolutions: [],
    });
    expect(refused._meta?.["cubby/error"]).toMatchObject({
      reason: "MACHINERY_DECISION_NOT_OFFERED",
    });
    expect(JSON.stringify(refused)).toContain(
      `${target.shortcode} already has this order number`,
    );
    expect(JSON.stringify(refused)).toContain(
      "do not prepare or commit it again",
    );
  });

  it.each([
    [true, "Set vendorId"],
    [false, "mail_resolve"],
  ])(
    "answers a printed shop under a proven marketplace (own site: %s)",
    async (ownSite, advice) => {
      const orderId = "SYN-4820";
      const { call, source, vendor } = await liveMailClaim(undefined, {
        orderId,
        ownSite,
        bodyText:
          "Order SYN-4820\nSold by Paper Lantern Stall\nPaper lantern $8.00 x 1\nTotal $11.00",
      });
      const prepare = (seller: object) =>
        call("purchase_import", "prepare", {
          orders: [
            {
              itemOperationId: "synthetic-market-order",
              stableOrderId: "synthetic-market-order",
              evidenceChecksum: source.checksum,
              extractionRevision: "synthetic",
              lineIds: ["synthetic-line"],
              ...seller,
              source: {
                kind: "mail_message",
                externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
                checksum: source.checksum,
              },
              extraction: {
                status: "needs_review",
                reason: "open_total",
                detail: "The total is above the printed item.",
                candidate: {
                  orderId,
                  orderedAt: null,
                  merchant: "Paper Lantern Stall",
                  currency: "USD",
                  printedGrandTotal: 11,
                  lines: [
                    {
                      title: "Paper lantern",
                      amount: 8,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                },
              },
            },
          ],
        });
      const refused = JSON.stringify(
        await prepare({ vendor: { name: "Paper Lantern Stall" } }),
      );
      expect(refused).toContain(vendor.shortcode);
      expect(refused).toContain(advice);
      // Past the check, prepare asks a model that this harness does not have.
      expect(
        (await prepare({ vendorId: vendor.shortcode }))._meta?.["cubby/error"],
      ).toMatchObject({ reason: "AI_GATEWAY_UNAVAILABLE" });
    },
  );

  it("fences member controls, hard removal and unproved targets under a live Pi claim", async () => {
    const { call, source, posting } = await liveMailClaim();
    const advisory = await call("purchase_import", "mail_resolve", {
      ...source,
      disposition: {
        kind: "linked",
        purchaseIds: ["PUR-ABCD"],
        event: "confirmation",
      },
    });
    expect(advisory._meta?.["cubby/error"]).toMatchObject({
      reason: "MACHINERY_DECISION_NOT_OFFERED",
    });
    for (const [tool, action, input] of [
      ["ai_funding", "reset_funding_refusal", {}],
      [
        "purchase_import",
        "discover_mail",
        { mailboxId: "synthetic@example.test" },
      ],
      [
        "entity",
        "merge",
        {
          entity: "ingredient",
          data: { keepId: "ING-ABCD", mergeIds: ["ING-BCDE"] },
        },
      ],
      [
        "machinery",
        "decide",
        {
          questionId: crypto.randomUUID(),
          actionId: "same",
        },
      ],
      ["finance_read", "duplicate_fold_receipt", { purchaseId: "PUR-ABCD" }],
      [
        "finance",
        "undo_duplicate_fold",
        { purchaseId: "PUR-ABCD", reconcileId: crypto.randomUUID() },
      ],
      [
        "entity",
        "merge",
        {
          entity: "product",
          data: { keepId: "PRD-ABCD", mergeIds: ["PRD-BCDE"] },
        },
      ],
      [
        "finance",
        "allocate_settlement",
        {
          transactionId: posting.shortcode,
          priorAllocations: [],
          allocations: [],
        },
      ],
    ] satisfies [string, string, AgentToolArguments][]) {
      const result = await call(tool, action, input);
      expect(result._meta?.["cubby/error"]).toMatchObject({
        reason:
          action === "allocate_settlement" ||
          (tool === "entity" && input.entity === "product")
            ? "MACHINERY_DECISION_NOT_OFFERED"
            : "RUN_CONTROL_REFUSED",
      });
    }
  });

  async function prepareClaimedPosting() {
    const { call, source, posting, party, vendor, target, orderId } =
      await liveMailClaim();
    // A claimed receipt can settle only its own unique, independently matched posting.
    const [receipt] = await getDb(ctx.db)
      .select({ id: email.id })
      .from(email)
      .where(eq(email.messageId, source.messageId));
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        id: crypto.randomUUID(),
        vendorId: vendor.id,
        orderKey: orderId,
        purchaseId: target.id,
        sourceKind: "mail_message",
        sourceExternalKey: source.messageId,
        ledgerPartyId: party.id,
        emailId: receipt!.id,
        checksum: source.checksum,
        contentFingerprint: source.checksum,
        productBindings: [],
        factKeys: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            merchant: vendor.name,
            orderedAt: "2026-09-02",
            currency: "USD",
            printedGrandTotal: 4,
            lines: [
              { title: "Synthetic item", amount: 4, lineKind: "principal" },
            ],
            payments: [],
          },
        },
      });
    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `synthetic:categorization:${posting.id}`,
      kind: "duplicate_or_conflict",
      clusterKey: "synthetic",
      prompt: "Which category should apply?",
      primaryEntity: "financialTransaction",
      primaryEntityId: posting.id,
      primaryShortcode: posting.shortcode,
      actions: [],
    });
    const allocation = { purchaseId: target.shortcode, amount: 4 };
    const link = (action: "allocate_settlement" | "converge") =>
      call("finance", action, {
        transactionId: posting.shortcode,
        ...(action === "converge"
          ? {}
          : {
              priorAllocations: [],
              allocations: [{ ...allocation, confirmsMerchant: false }],
            }),
      });
    const readLinks = () =>
      getDb(ctx.db)
        .select({
          id: financialTransactionAllocation.purchaseId,
          confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
          amount: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(
          sql`${financialTransactionAllocation.transactionId} = ${posting.id} and ${financialTransactionAllocation.deletedAt} is null`,
        );
    return {
      call,
      link,
      readLinks,
      allocation,
      target,
      posting,
      vendor,
      party,
      question,
    };
  }

  it("refuses confirmsMerchant on delegated finance.allocate_settlement", async () => {
    const { call, readLinks, posting, target } = await prepareClaimedPosting();
    const rejected = await call("finance", "allocate_settlement", {
      transactionId: posting.shortcode,
      priorAllocations: [],
      allocations: [
        { purchaseId: target.shortcode, amount: 4, confirmsMerchant: true },
      ],
    });
    expect(rejected._meta?.["cubby/error"]).toMatchObject({
      reason: "MACHINERY_DECISION_NOT_OFFERED",
    });
    expect(await readLinks()).toEqual([]);
  });

  it.each(["allocate_settlement", "converge"] as const)(
    "holds finance.%s while the purchase has a grouped duplicate review",
    async (action) => {
      const { link, readLinks, target } = await prepareClaimedPosting();
      const clusterKey = `settlement:order-duplicates:${target.id}`;
      const review = await upsertNeedsYouQuestion(ctx.db, {
        dedupeKey: `${clusterKey}:0123456789abcdef`,
        clusterKey,
        kind: "duplicate_or_conflict",
        primaryEntity: "purchase",
        primaryEntityId: target.id,
        primaryShortcode: target.shortcode,
        prompt: "Do the other payments cover this order?",
        actions: [],
      });
      const result = await link(action);
      const [current] = await getDb(ctx.db)
        .select({ status: needsYouQuestion.status })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.id, review!.id));
      expect(current?.status).toBe("open");
      expect(await readLinks()).toEqual([]);
      expect(result._meta?.["cubby/error"]).toMatchObject({
        reason: "MACHINERY_DECISION_NOT_OFFERED",
      });
    },
  );

  it.each(["allocate_settlement", "converge"] as const)(
    "holds finance.%s while the purchase has an open likelyDuplicates row (without any legacy review card)",
    async (action) => {
      const { link, readLinks, target, vendor } = await prepareClaimedPosting();
      const other = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-02",
        statedTotal: 400n,
      });
      const listed = await upsertNeedsYouQuestion(ctx.db, {
        dedupeKey: `likely-duplicate:purchase:${[target.id, other.id].sort().join("|purchase:")}`,
        clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
        kind: "duplicate_or_conflict",
        primaryEntity: "purchase",
        primaryEntityId: target.id,
        primaryShortcode: target.shortcode,
        secondaryEntity: "purchase",
        secondaryEntityId: other.id,
        secondaryShortcode: other.shortcode,
        prompt: "Are these two purchases the same?",
        actions: [],
        metadata: {
          duplicateList: {
            version: 1,
            entity: "purchase",
            candidateKey: `purchase:${[target.id, other.id].sort().join("|purchase:")}`,
            rank: "likely",
            evidence: [
              {
                code: "same_store_exact_total_bank_match",
                weight: "strong",
                facts: { amountMinor: { $bigint: "400" }, daysApart: 0 },
              },
            ],
            digest: "a".repeat(64),
            cause: null,
            members: {
              kind: "pair",
              memberIds: [target.id, other.id].sort(),
            },
          },
        },
      });
      const result = await link(action);
      const [current] = await getDb(ctx.db)
        .select({ status: needsYouQuestion.status })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.id, listed!.id));
      expect(current?.status).toBe("open");
      expect(await readLinks()).toEqual([]);
      expect(result._meta?.["cubby/error"]).toMatchObject({
        reason: "MACHINERY_DECISION_NOT_OFFERED",
      });
    },
  );

  it.each(["allocate_settlement", "converge"] as const)(
    "holds finance.%s on a live competing bank duplicate before async sweep and proceeds once marked Different",
    async (action) => {
      const { link, readLinks, target, posting, vendor, party } =
        await prepareClaimedPosting();
      // Seed a +1c competing bank lump on the same day so `purchaseDuplicateDetector`
      // ranks it `likely` without creating a twin-charge ambiguity against `posting`.
      const competingBankPurchase = await insertWithShortcode(
        ctx.db,
        "purchase",
        {
          vendorId: vendor.id,
          date: "2026-09-02",
          statedTotal: 401n,
          purchaserOverrideId: party.id,
        },
      );
      const competingTx = await insertWithShortcode(
        ctx.db,
        "financialTransaction",
        {
          accountId: posting.accountId,
          kind: "purchase",
          status: "posted",
          amount: 401n,
          transactionDate: "2026-09-02",
          postedDate: "2026-09-02",
          merchant: vendor.name,
          proofTier: "proven",
        },
      );
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        transactionId: competingTx.id,
        purchaseId: competingBankPurchase.id,
        amountMinor: 401n,
      });
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: competingBankPurchase.id,
        name: vendor.name,
        cost: 401n,
        date: "2026-09-02",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "allocation",
        lineKind: "principal",
        future: false,
      });

      // No legacy card and no likelyDuplicates row yet, but live detection still blocks.
      const held = await link(action);
      expect(await readLinks()).toEqual([]);
      expect(held._meta?.["cubby/error"]).toMatchObject({
        reason: "MACHINERY_DECISION_NOT_OFFERED",
      });

      // Marking the competing pair Different clears the hold so automatic matching proceeds.
      const [subject, slot] = [
        `purchase:${target.id}`,
        `purchase:${competingBankPurchase.id}`,
      ].sort();
      await getDb(ctx.db).insert(decision).values({
        channel: "identity",
        kind: "distinct",
        subject: subject!,
        slot: slot!,
        other: slot!,
        field: null,
        value: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

      const allowed = await link(action);
      expect(allowed.isError).toBeFalsy();
      expect(await readLinks()).toEqual([
        { id: target.id, amount: 400n, confirmsMerchant: false },
      ]);
    },
  );

  it("does not hold finance.converge when only a possible duplicate row exists", async () => {
    const { link, readLinks, target } = await prepareClaimedPosting();
    const otherVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Far Store",
    });
    const weakOther = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: otherVendor.id,
      date: "2026-09-06",
      statedTotal: 400n,
    });
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `likely-duplicate:purchase:${[target.id, weakOther.id].sort().join("|purchase:")}`,
      clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
      kind: "duplicate_or_conflict",
      primaryEntity: "purchase",
      primaryEntityId: target.id,
      primaryShortcode: target.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: weakOther.id,
      secondaryShortcode: weakOther.shortcode,
      prompt: "Are these two purchases the same?",
      actions: [],
      metadata: {
        duplicateList: {
          version: 1,
          entity: "purchase",
          candidateKey: `purchase:${[target.id, weakOther.id].sort().join("|purchase:")}`,
          rank: "possible",
          evidence: [
            {
              code: "cross_store_exact_total_near_date",
              weight: "weak",
              facts: { amountMinor: { $bigint: "400" }, daysApart: 4 },
            },
          ],
          digest: "b".repeat(64),
          cause: null,
          members: {
            kind: "pair",
            memberIds: [target.id, weakOther.id].sort(),
          },
        },
      },
    });
    const result = await link("converge");
    expect(result.isError).toBeFalsy();
    expect(await readLinks()).toEqual([
      { id: target.id, amount: 400n, confirmsMerchant: false },
    ]);
  });

  async function linkClaimedPosting(
    action: "allocate_settlement" | "converge",
  ) {
    const {
      link,
      readLinks,
      allocation,
      target,
      posting,
      vendor,
      party,
      question,
    } = await prepareClaimedPosting();
    const result = await link(action);
    expect(result.structuredContent).toMatchObject(
      action === "converge"
        ? { status: "applied", purchaseId: target.shortcode }
        : { transactionId: posting.shortcode, allocations: [allocation] },
    );
    expect(await readLinks()).toEqual([
      { id: target.id, amount: 400n, confirmsMerchant: false },
    ]);
    const [unrelated] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(unrelated?.status).toBe("open");
    const undo = {
      transactionId: parseShortcodeFor(
        "financialTransaction",
        posting.shortcode,
      ),
      priorAllocations: [
        {
          purchaseId: parseShortcodeFor("purchase", target.shortcode),
          amount: 4,
          confirmsMerchant: false,
        },
      ],
      allocations: [],
    };
    return { readLinks, undo, posting, vendor, party };
  }

  it("preserves the member’s replacement allocation on stale undo after delegated convergence", async () => {
    const { readLinks, undo, vendor, party } =
      await linkClaimedPosting("converge");
    const replacement = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-REPLACEMENT",
      date: "2026-09-02",
      statedTotal: 400n,
      purchaserOverrideId: party.id,
    });
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        ...undo,
        allocations: [
          {
            purchaseId: parseShortcodeFor("purchase", replacement.shortcode),
            amount: 4,
            confirmsMerchant: false,
          },
        ],
      },
      ctx.actor,
    );
    await expect(
      applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    expect(await readLinks()).toMatchObject([
      { id: replacement.id, amount: 400n },
    ]);
  });

  it("undoes a delegated settlement without changing the posting’s proof tier", async () => {
    const { readLinks, undo, posting } = await linkClaimedPosting(
      "allocate_settlement",
    );
    await applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor);
    expect(await readLinks()).toEqual([]);
    const [after] = await getDb(ctx.db)
      .select({ proofTier: financialTransaction.proofTier })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, posting.id));
    expect(after?.proofTier).toEqual(posting.proofTier);
  });

  it("publishes the same catalog to a member and a delegated coordinator", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Catalog photo member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });
    const requestContext = createTestRequestContext(ctx.db, {
      auth: { userId: ctx.actor.userId },
    });
    const { tools } = await listMcpTools(
      createMcpServer(),
      requireActor(requestContext),
      {
        purchaseAgent: { runId: run.id, grantId: "catalog-photo-grant" },
      },
    );
    const member = await listMcpTools(
      createMcpServer(),
      requireActor(requestContext),
      {},
    );
    expect(tools).toEqual(member.tools);
  });

  // Failure modes: the outer action hides the writer's choice; omission or
  // an unsupported choice must not resolve the retained finding.
  it("dismisses retained findings through the published operation action", async () => {
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const described = await callMcpTool(
      createMcpServer(),
      "purchase_import",
      { action: "describe", input: { actions: ["review_import_evidence"] } },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(described.structuredContent).toMatchObject({
      actions: [
        {
          inputSchema: {
            properties: {
              operationAction: { enum: ["apply", "dismiss"] },
            },
          },
        },
      ],
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic finding member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
      status: "completed",
    });
    const finding = await seedRunFinding(ctx.db, {
      runId,
      ledgerPartyId: party.id,
      entityKind: "run",
      entityId: runId,
      kind: "synthetic-review",
      summary: "Synthetic review finding",
      evidenceFingerprint: "synthetic-review-fingerprint",
    });
    if (!finding) throw new Error("Synthetic finding missing");
    const call = (operationAction?: string) => {
      const input: Record<string, string> = { id: finding.id };
      if (operationAction !== undefined)
        input.operationAction = operationAction;
      const args: ToolArguments = { action: "review_import_evidence", input };
      return callMcpTool(
        createMcpServer(),
        "purchase_import",
        args,
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
    };
    expect((await call()).isError).toBe(true);
    expect((await call("unsupported")).isError).toBe(true);
    const result = await call("dismiss");
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      id: finding.id,
      status: "dismissed",
    });
    const retained = await getDb(ctx.db).select().from(runFinding);
    expect(retained).toMatchObject([
      {
        id: finding.id,
        status: "dismissed",
        resolvedByUserId: ctx.actor.userId,
      },
    ]);
  });
});
