import { type PurchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, vi } from "vite-plus/test";
import { z } from "zod";

import {
  cubbyMcpExtension,
  runMcpClient,
} from "~/domains/purchase-agent/server/service/cubby-mcp";
import { readCodeExtension } from "~/domains/purchase-agent/server/service/read-code";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { resolveBrowserInstance } from "~/domains/retailer-capture/server/repo/grants";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  email as emailTable,
  orderMailEvent,
  browserAgentCommand,
  browserOrderLocator,
  run,
  shipment,
} from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import { handleMcpRequest } from "~/server/mcp/server";
import { mcpTestPrincipal } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { authorizePurchaseAgent } from "../repo/purchase-agent-workerd.fixtures";
import { runServicesFor } from "./agent-services";

/** Price against a pinned catalog, never the network. */
export function pinModelPricing() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json({
          openai: {
            models: { [QUALITY_MODEL]: { cost: { input: 2, output: 10 } } },
          },
        })
      : realFetch(input, init),
  );
}

/** Shared setup for the host-service integration tests and their opt-in evals. */
export function agentServicesFixtures(ctx: ReturnType<typeof withTestDb>) {
  const pendingWaitUntil: Promise<unknown>[] = [];
  const testExecutionCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      pendingWaitUntil.push(promise);
    },
  };
  afterEach(async () => {
    if (pendingWaitUntil.length > 0) {
      await Promise.allSettled(pendingWaitUntil.splice(0));
    }
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });
  async function services() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic import member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const owned = await insertWithShortcode(ctx.db, "run", {
      // An agent identity on a non-agent purpose must still be refused.
      agentSessionId: "synthetic-legacy-agent",
      purpose: "file_import",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
    });
    const env = fromPartial<Env>({
      HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
    });
    return {
      party,
      env,
      owned,
      host: runServicesFor(env, testExecutionCtx, owned.id),
    };
  }

  const memberClient = () =>
    runMcpClient(
      () =>
        fromPartial({
          mcpFetch: (request: Request) =>
            handleMcpRequest(request, undefined, {
              token: "",
              clientId: "synthetic-member",
              scopes: [],
              extra: {
                principal: mcpTestPrincipal(
                  requireActor(
                    createTestRequestContext(ctx.db, {
                      auth: { userId: ctx.actor.userId },
                    }),
                  ),
                ),
              },
            }),
        }),
      () => "synthetic-model",
    );

  const trackedBox = async (
    purchaseCode: NonNullable<
      Parameters<typeof recordShipmentEvidence>[1]["purchaseId"]
    >,
    trackingNumber: string,
    day = "2026-01-03",
    source?: Parameters<typeof recordShipmentEvidence>[1]["source"],
  ) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      {
        source: source ?? {
          kind: "tracking_page",
          url: "https://tracking.example/" + trackingNumber,
          externalKey: trackingNumber,
          capturedAt: day + "T19:00:00Z",
          content: "Synthetic tracking evidence",
        },
        purchaseId: purchaseCode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: trackingNumber,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: null,
            trackingNumber,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "pickup",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "date", value: day },
                rawStatus: "Picked up",
                location: null,
                carrierId: null,
                carrierName: null,
                trackingNumber,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    return row!;
  };

  function insertCompletedBrowserRead(input: {
    runId: RunId;
    ledgerPartyId: LedgerPartyId;
    generation: string;
    piTaskId: string;
    url: string;
    title: string;
    kind: "order" | "page";
    text: string;
    targetGrantId?: typeof browserAgentCommand.$inferInsert.targetGrantId;
    links?: NonNullable<
      typeof browserAgentCommand.$inferInsert.observation
    >["links"];
    images?: NonNullable<
      typeof browserAgentCommand.$inferInsert.observation
    >["images"];
  }) {
    const parsedUrl = new URL(input.url);
    return getDb(ctx.db)
      .insert(browserAgentCommand)
      .values({
        runId: input.runId,
        ledgerPartyId: input.ledgerPartyId,
        userId: ctx.actor.userId,
        ...(input.targetGrantId !== undefined && {
          targetGrantId: input.targetGrantId,
        }),
        generation: input.generation,
        piTaskId: input.piTaskId,
        kind: "read",
        url: input.url,
        expectedHost: parsedUrl.host,
        status: "completed",
        expiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
        observation: {
          url: input.url,
          finalUrl: input.url,
          origin: parsedUrl.origin,
          title: input.title,
          kind: input.kind,
          headings: [],
          text: input.text,
          tables: [],
          identifiers: {},
          links: input.links ?? [],
          images: input.images ?? [],
          challenge: { detected: false },
          truncated: false,
          observedAt: new Date().toISOString(),
        },
      })
      .returning({ id: browserAgentCommand.id });
  }

  async function minimalRepairRun(
    orderUrl: string,
    mode: "repair" | "investigate" = "investigate",
  ) {
    const { party, owned } = await services();
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Ceramics",
      website: "https://store.example",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: "2026-01-02",
      orderId: "TEST-495",
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const member = {
      ...party,
      shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
    };
    const generation = crypto.randomUUID();
    await db
      .update(run)
      .set({
        purpose: "purchase_repair",
        coordinatorModel: coordinatorModelFor("purchase_repair"),
        dispatchEventId: generation,
        input: {
          kind: "purchase_repair",
          mode,
          purchaseId: order.id,
          purchaseShortcode: order.shortcode,
          initialUrl: orderUrl,
          allowedOrigins: ["store.example"],
        },
      })
      .where(eq(run.id, owned.id));
    return { party, member, owned, db, vendor, account, order, generation };
  }

  async function parcelFixture(
    orderUrl: string,
    mode: "repair" | "investigate" = "investigate",
    siblingDay = "2026-07-03",
  ) {
    const { purchaseRepairContextMcpResult } =
      await import("@cubby/schemas/purchase-agent-services");

    const { party, member, owned, db, vendor, order, generation } =
      await minimalRepairRun(orderUrl, mode);
    await db.insert(browserOrderLocator).values({
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      purchaseId: order.id,
      orderKey: "order:" + order.shortcode,
      verifiedAt: new Date(),
      detailUrl: orderUrl,
    });
    async function line(name: string, quantity: number) {
      const item = await insertWithShortcode(ctx.db, "product", { name });
      const expense = await insertWithShortcode(ctx.db, "expense", {
        name,
        purchaseId: order.id,
        productId: item.id,
        productQuantity: quantity,
        lineKind: "principal",
        cost: 1000n,
        date: "2026-01-02",
        costType: "materials",
        trade: "other",
      });
      return {
        productId: item.shortcode,
        expenseId: expense.shortcode,
        quantity,
      };
    }
    const green = await line("Pine cup green", 2);
    const blue = await line("Pine cup blue", 2);
    const box = (number: string, day?: string) =>
      trackedBox(order.shortcode, number, day);
    const sibling = await box("TESTTRACKB", siblingDay);
    const target = await box("TESTTRACKA");
    const invoke = memberClient();
    const instance = await resolveBrowserInstance(
      ctx.db,
      ctx.actor.userId,
      crypto.randomUUID(),
      { autoRegister: true },
    );
    expect(instance.kind).toBe("active");
    async function load() {
      const result = await invoke("run_read", {
        action: "repair_context",
        input: { runId: owned.shortcode },
      });
      const snapshot = purchaseRepairContextMcpResult.parse(
        result.structuredContent,
      );
      expect(snapshot).toMatchObject({
        mode,
        initialUrl: orderUrl,
        allowedOrigins: ["store.example"],
        hasConnectedBrowser: true,
      });
      expect(snapshot.purchase?.orderUrl).toBe(orderUrl);
      return snapshot;
    }
    return {
      vendor,
      owned,
      db,
      order,
      blue,
      green,
      target,
      sibling,
      invoke,
      load,
      generation,
      member,
    };
  }

  async function paperAccount() {
    const { party, env, owned, host } = await services();
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic paper supplier",
      website: "https://paper.example",
      orderEvidence: "online_account",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    return {
      env,
      party,
      vendor,
      account,
      owned,
      host,
      attachHome: async (runId: string) => {
        const home = "https://paper.example/";
        const db = getDb(ctx.db);
        const [current] = await db
          .select()
          .from(run)
          .where(eq(run.shortcode, runId));
        if (!current?.dispatchEventId) throw Error("Expected a dispatched Run");
        await insertCompletedBrowserRead({
          runId: current.id,
          ledgerPartyId: party.id,
          generation: current.dispatchEventId,
          piTaskId: "seed",
          url: home,
          title: "Account home",
          kind: "page",
          text: "Orders",
        });
        return current;
      },
      seed: async () => {
        for (let i = 0; i < 126; i++) {
          await insertWithShortcode(ctx.db, "purchase", {
            vendorId: vendor.id,
            vendorAccountId: account.id,
            createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, i)),
            date:
              i === 0 ? "2026-08-14" : i === 12 ? "2026-09-27" : "2026-10-01",
            orderId: "PAPER-" + (3100 + i),
          });
        }
      },
      start: async () => {
        const invoke = memberClient();
        const start = await withCfEnv(
          {
            ...env,
            BACKGROUND_QUEUE: fromPartial<Env["BACKGROUND_QUEUE"]>({
              send: vi.fn(async () => {}),
            }),
          },
          () =>
            invoke("run", {
              action: "start_repair",
              input: {
                vendorAccountShortcode: account.shortcode,
                mode: "repair",
              },
            }),
        );
        const { runId } = z
          .object({ runId: z.string() })
          .parse(start.structuredContent);
        return { invoke, runId };
      },
    };
  }

  // Match the private repair catalog in run-agent. Only the read sandbox
  // differs in the direct-call control.
  function installRepairReads(
    registry: ReturnType<typeof createRegistry>,
    runId: string,
    generation: string,
    invoke: ReturnType<typeof runMcpClient>,
    codeMode: boolean,
  ) {
    registry.install(
      cubbyMcpExtension(
        purchaseAgentToolCatalog("purchase_repair"),
        invoke,
        async () => generation,
        runId,
        codeMode,
      ),
    );
    registry.install(createToolSearchExtension());
    if (codeMode)
      registry.install(
        readCodeExtension(
          new CodemodeSandbox(),
          "purchase_repair",
          () => "saved",
        ),
      );
  }

  async function linkMailToPurchase(input: {
    orderMailId: typeof orderMailEvent.$inferInsert.orderMailId;
    purchaseId: PurchaseId;
    orderId: string | null;
    sourceKey: string;
    checksum: string;
  }) {
    const event = await insertAndReturn(ctx.db, orderMailEvent, {
      orderMailId: input.orderMailId,
      event: "placed",
      orderId: input.orderId,
      sourceKey: input.sourceKey,
    });
    await seedEmailLinkDecision(ctx.db, {
      eventId: event.id,
      purchaseId: input.purchaseId,
      decision: "linked",
      evidenceChecksum: input.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });
  }

  async function linkedSources(
    partyId: LedgerPartyId,
    purchaseId: PurchaseId,
    vendorId: VendorId,
    marker: string,
    bodyText = "Synthetic private body for SYN-0",
    eventNumber: string | null = "SYN-0",
    bodyHtml: string | null = null,
    sender = "receipt@example.test",
  ) {
    await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: partyId,
      linkedPurchaseId: purchaseId,
      shopOrderId: "synthetic-" + marker,
      source: "shopify",
      displayName: marker,
      rawPayload: { private: "Synthetic private payload" },
    });
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: partyId,
      mailboxId: "synthetic-" + marker,
      messageId: "synthetic-" + marker,
      vendorId: vendorId,
      sender,
      subject: marker,
      receivedAt: new Date(),
      rawChecksum: "e".repeat(64),
      content: {
        bodyText,
        bodyHtml,
        snippet: null,
      },
    });
    await linkMailToPurchase({
      orderMailId: mail.id,
      purchaseId,
      orderId: eventNumber,
      sourceKey: "synthetic-" + marker,
      checksum: "e".repeat(64),
    });
    return mail;
  }

  async function receiptFixture(
    number = "SYN-0",
    body = "Synthetic private body for " + number,
    html: string | null = null,
  ) {
    const { vendor, account, party, owned, host } = await paperAccount();
    const db = getDb(ctx.db);
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: "2026-10-01",
      orderId: null,
    });
    const mail = await linkedSources(
      party.id,
      order.id,
      vendor.id,
      "receipt",
      body,
      number === "SYN-0" ? number : null,
      html,
    );
    const [source] = await db
      .update(emailTable)
      .set({ classification: "related", status: "completed" })
      .where(eq(emailTable.id, mail.emailId))
      .returning();
    if (!source) throw Error("Missing receipt");
    const generation = crypto.randomUUID();
    const target: PurchaseRepairRunInput = {
      kind: "purchase_repair",
      targetKind: "vendor_account",
      mode: "repair",
      vendorAccountId: account.id,
      vendorAccountShortcode: account.shortcode,
      vendorId: vendor.id,
      vendorName: vendor.name,
      initialUrl: null,
      allowedOrigins: [],
      reconciliation: { mode: "fill_gaps", from: "2026-10-01" },
    };
    await db
      .update(run)
      .set({
        purpose: "purchase_repair",
        coordinatorModel: coordinatorModelFor("purchase_repair"),
        dispatchEventId: generation,
        input: target,
      })
      .where(eq(run.id, owned.id));
    const input = {
      purchaseShortcode: order.shortcode,
      emailShortcode: source.shortcode,
    };
    const action = "repair_receipt";
    const invoke = runMcpClient(
      () => host,
      () => "synthetic-model",
      "purchase_repair",
    );
    const read = (extra = {}) =>
      invoke("run_read", {
        action,
        input: { ...input, ...extra },
        _runExecution: {
          runId: owned.id,
          generation,
          operationId: "read:receipt",
        },
      });
    const member = memberClient();
    const direct = (extra = {}) =>
      member("run_read", {
        action,
        input: { runId: owned.shortcode, ...input, ...extra },
      });
    return {
      vendor,
      account,
      party,
      owned,
      db,
      order,
      mail,
      source,
      generation,
      invoke,
      target,
      input,
      action,
      read,
      member,
      direct,
    };
  }
  return {
    pendingWaitUntil,
    testExecutionCtx,
    services,
    memberClient,
    trackedBox,
    insertCompletedBrowserRead,
    minimalRepairRun,
    parcelFixture,
    paperAccount,
    installRepairReads,
    linkMailToPurchase,
    linkedSources,
    receiptFixture,
  };
}
