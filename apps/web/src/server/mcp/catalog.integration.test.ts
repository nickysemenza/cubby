import { imageId as parseImageId } from "@cubby/schemas/identifiers";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { recordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { StatusCodes } from "http-status-codes";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyShortcode } from "tooling/product-category-fixtures";
import { seedFieldSuggestion } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email } from "~/server/db/schema";
import { aiAnalysis, photoRunImage, run as runTable } from "~/server/db/schema";
import { startPhotoInventoryRun } from "~/server/domains/photo-import/repo/run/photo-run";
import { retainedMailFixture } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { authorizePurchaseAgent } from "~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures";
import { syntheticMailImportRun } from "~/server/domains/purchase-import/service/gmail/execution.fixtures";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { decide, recordSubject } from "~/server/kernel/api";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  makeExpenseInput,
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
            roots: [{ entityKind: "product", entityId: product.id }],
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
    const snapshot = async () =>
      await getDb(ctx.db).execute(
        sql`
      SELECT (SELECT count(*) FROM "Run") AS runs, (SELECT count(*) FROM "Pass") AS passes,
        (SELECT count(*) FROM "Suggestion") AS suggestions,
        (SELECT coalesce(sum("costMinor"),0) FROM "Expense" WHERE "deletedAt" IS NULL) AS money
    `,
        "objects",
      );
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

  it("reads the same entity kinds through the Mail coordinator and a Member session", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Catalog kinds member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      ledgerPartyId: party.id,
      mailboxId: "catalog-kinds@example.com",
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const read = (entity: string) =>
      callMcpTool(
        createMcpServer(),
        "entity_read",
        { action: "list", entity },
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
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic envelope member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      ledgerPartyId: party.id,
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
    const refusal = z
      .object({
        "cubby/error": z.object({
          code: z.enum(["BAD_REQUEST", "INTERNAL_SERVER_ERROR"]),
        }),
      })
      .parse(result._meta)["cubby/error"];
    expect(StatusCodes[refusal.code]).toBe(400);
    expect(JSON.stringify(result.content)).not.toContain("input_schema");
  });

  it("requires an admitted source before an import commit", async () => {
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
    expect(commit.isError).toBe(true);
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

  it("fences member controls, hard removal and unproved targets under a live Pi claim", async () => {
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
      amount: 400n,
      postedDate: "2026-09-02",
    });
    const mailboxId = "synthetic-claims";
    const source = {
      mailboxId,
      messageId: "synthetic-offer",
      checksum: "a".repeat(64),
    };
    const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId,
      ledgerPartyId: party.id,
    });
    await retainedMailFixture(ctx.db, { ...source, ledgerPartyId: party.id });
    await getDb(ctx.db)
      .update(email)
      .set({ runId, status: "researching" })
      .where(eq(email.messageId, source.messageId));
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const generation = crypto.randomUUID();
    await getDb(ctx.db)
      .update(runTable)
      .set({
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
        known: {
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
    const { startPass } = await import("~/server/kernel/api");
    const { runExecutePass } = await import("~/server/workflows/runs/run-pass");
    await startPass(ctx.db, runExecutePass, {
      key: runId,
      runId,
      cursor: { coordinator: true, runId, events: [] },
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "claimToken"=${passToken}::uuid, "claimDeadline"=clock_timestamp()+interval '10 minutes' WHERE name='run.execute' AND key=${runId}`,
    );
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
          ...(tool === "entity" ? args : { input: args }),
          _runExecution: {
            runId,
            operationId: crypto.randomUUID(),
            generation,
          },
        },
        principal,
        extra,
      );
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
          entity: "product",
          id: "PRD-ABCD",
          decisions: [{ channel: "identity", kind: "same", field: "PRD-BCDE" }],
        },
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
          tool === "finance" ||
          (tool === "entity" && input.entity === "product")
            ? "MACHINERY_DECISION_NOT_OFFERED"
            : "RUN_CONTROL_REFUSED",
      });
    }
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
  it("dismisses and applies retained findings through the published operation action", async () => {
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
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic finding Product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic maker"),
    });
    const { output: expense } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic unbound line",
        cost: 12,
        productId: null,
      }),
    );
    const expenseId = await resolveOrThrow(ctx.db, "expense", expense.id);
    const proposal = await seedRunFinding(ctx.db, {
      ledgerPartyId: party.id,
      entityKind: "expense",
      entityId: expenseId,
      kind: "wrong_product",
      summary: "Synthetic reviewed Product identity",
      evidenceFingerprint: "synthetic-product-fingerprint",
      proposedFix: {
        kind: "relink_product",
        expenseId,
        productId: product.id,
      },
    });
    if (!proposal) throw new Error("Synthetic proposal missing");
    const applied = await callMcpTool(
      createMcpServer(),
      "purchase_import",
      {
        action: "review_import_evidence",
        input: { operationAction: "apply", id: proposal.id },
      },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(applied.isError).not.toBe(true);
    expect(applied.structuredContent).toMatchObject({
      id: proposal.id,
      status: "applied",
    });
    const readback = await callMcpTool(
      createMcpServer(),
      "entity_read",
      {
        action: "get",
        entity: "expense",
        id: expense.id,
        resultDetail: "full",
      },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(readback.isError).not.toBe(true);
    expect(readback.structuredContent).toMatchObject({
      item: {
        cost: 12,
        fields: {
          productId: {
            result: {
              decision: {
                outcome: { kind: "value", value: product.shortcode },
              },
            },
          },
        },
      },
    });
  });

  // Regression: the unfiltered queue returned each suggestion's stored record
  // uuid instead of the record's shortcode.
  it("names suggestion queue records by shortcode", async () => {
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic suggestion product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic maker"),
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
      status: "completed",
    });
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject("product", product.id),
        field: "categoryId",
        value: null,
      },
    ]);
    await seedFieldSuggestion(
      ctx.db,
      {
        runId,
        entity: "product",
        recordId: product.id,
        field: "categoryId",
        // A Disagreement: the queue lists what needs a person.
        currentValue: null,
        suggestedValue: taxonomyShortcode("food"),
        confidence: 0.9,
        model: "typesafe/jev",
        kind: "correction",
        status: "pending",
      },
      true,
    );
    await drainStoredDerived(ctx.db);
    const queue = await callMcpTool(
      createMcpServer(),
      "suggestions_read",
      { action: "list", input: { entity: "product" } },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(queue.isError).not.toBe(true);
    expect(queue.structuredContent).toMatchObject({
      items: [
        {
          family: "field",
          record: { entity: "product", id: product.shortcode },
          evidence: { entity: "product", recordId: product.shortcode },
        },
      ],
    });
  });
});
