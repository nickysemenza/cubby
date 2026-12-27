import type { StartPurchaseInvestigationInput } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor, type UserId } from "@cubby/schemas/identifiers";
import type {
  CommitPurchaseImportInput,
  ExtractedOrderCandidate,
  preparePurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, isNull } from "drizzle-orm";
import type { withTestDb } from "tooling/test/test-setup";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { runMcpClient } from "~/domains/purchase-agent/server/service/cubby-mcp";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import type { GmailProvider } from "~/domains/purchase-import/server/repo/gmail/types";
import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import { startPurchaseInvestigation } from "~/domains/retailer-capture/server/operations/browser-repair";
import {
  DAY,
  type Household,
  ORDER,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { savedPageFixture } from "~/domains/retailer-capture/server/operations/saved-page.fixtures";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { account, user } from "~/server/db/auth.schema";
import { purchase, run } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { requireActor } from "~/server/http/request-context";
import { handleMcpRequest } from "~/server/mcp/server";
import { mcpTestPrincipal } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

export function investigationFixture(ctx: ReturnType<typeof withTestDb>) {
  const saved = savedPageFixture(ctx);
  const { q, inEnv } = saved;
  const actorRow = async () => {
    const [row] = await q()
      .select()
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    return row!;
  };
  const addMember = async (id: UserId, name: string, email: string) => {
    await q().insert(user).values({ id, name, email, updatedAt: new Date() });
    return insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      userId: id,
      name,
    });
  };
  const connectMailbox = async (mailboxId: string, userId: string) => {
    const id = crypto.randomUUID();
    await q().insert(account).values({
      id,
      providerId: "google",
      accountId: mailboxId,
      userId,
      scope: GMAIL_READONLY_SCOPE,
      updatedAt: new Date(),
    });
    return id;
  };
  const startInvestigation = (
    party: Household["party"],
    input: StartPurchaseInvestigationInput,
    actor: { name: string; email: string | null } = {
      name: party.name,
      email: null,
    },
  ) =>
    inEnv(() =>
      startPurchaseInvestigation(
        ctx.db,
        { userId: ctx.actor.userId, name: actor.name, email: actor.email },
        {
          ...party,
          shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
        },
        input,
      ),
    );
  const agentHost = (runId: string) =>
    runServicesFor(
      fromPartial<Env>({
        HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
      }),
      { waitUntil: (work) => void work.catch(() => {}) },
      runId,
    );
  const seedReceiptCharge = (
    { card, vendor }: Pick<Household, "card" | "vendor">,
    date: string = DAY,
    rawDescription?: string | null,
  ) =>
    seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: 2000n,
      merchant: vendor.name,
      merchantVendorId: vendor.id,
      transactionDate: date,
      postedDate: date,
      rawDescription,
    });
  const livePurchases = (vendorId: Household["vendor"]["id"]) =>
    q()
      .select()
      .from(purchase)
      .where(and(eq(purchase.vendorId, vendorId), isNull(purchase.deletedAt)));
  const classifyReceipt = async (
    provider: GmailProvider,
    {
      ledgerPartyId,
      mailboxId,
      messageId,
      emailId,
    }: {
      ledgerPartyId: string;
      mailboxId: string;
      messageId: string;
      emailId?: string;
    },
  ) => {
    const classifiers = await q()
      .select()
      .from(run)
      .where(eq(run.purpose, "mail_reclassify"));
    const classifier = emailId
      ? classifiers.find((entry) =>
          mailReclassifyRunInput
            .parse(entry.input)
            .emails?.some((record) => record.emailId === emailId),
        )
      : classifiers[0];
    return ingestGmailMessages(ctx.db, provider, {
      ledgerPartyId,
      mailboxId,
      messageIds: [messageId],
      runId: classifier!.id,
      reclassify: true,
      triage: async () => "related",
      relevance: async () => ({
        classification: "related",
        reason: "Synthetic receipt",
      }),
    });
  };

  /** The broad MCP a member connects, with no Run or agent behind it. */
  const memberMcp = (userId: UserId = ctx.actor.userId) =>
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
                    createTestRequestContext(ctx.db, { auth: { userId } }),
                  ),
                ),
              },
            }),
        }),
      () => "synthetic-model",
    );

  return {
    ...saved,
    memberMcp,
    actorRow,
    addMember,
    connectMailbox,
    startInvestigation,
    agentHost,
    seedReceiptCharge,
    livePurchases,
    classifyReceipt,
  };
}

export function executionFor<Id extends string>(runId: Id, generation: string) {
  return (operationId: string) => ({ runId, generation, operationId });
}

export function syntheticAgent(
  services: () => ReturnType<typeof runServicesFor>,
  purpose?: "purchase_repair",
) {
  return runMcpClient(services, () => "synthetic-model", purpose);
}

export function investigationCalls(
  services: () => ReturnType<typeof runServicesFor>,
  runId: string,
  generation: string,
) {
  const invoke = syntheticAgent(services, "purchase_repair");
  const execute = executionFor(runId, generation);
  return (
    tool: "run" | "run_read",
    action: string,
    input: Parameters<typeof invoke>[1]["input"],
    operationId: string = crypto.randomUUID(),
  ) => invoke(tool, { action, input, _runExecution: execute(operationId) });
}

export function syntheticGmail(
  listMessages: GmailProvider["listMessages"],
  getMessage: GmailProvider["getMessage"],
  emailAddress?: string,
): GmailProvider {
  return {
    listMessages,
    getMessage,
    getProfile: async () => ({
      historyId: "100",
      ...(emailAddress === undefined ? {} : { emailAddress }),
    }),
    listHistory: async () => ({}),
    getAttachment: async () => ({}),
  };
}

export const plainMailPart = (text: string) => ({
  mimeType: "text/plain",
  body: { data: Buffer.from(text).toString("base64url") },
});

export const RECEIPT_TIME = `${DAY}T20:00:00Z`;
export const RECEIPT_VISA = "Visa ending in 4242 $20.00";

export function receiptCandidate(
  merchant: string,
  printedPayment = false,
): ExtractedOrderCandidate {
  return {
    orderId: ORDER,
    orderedAt: DAY,
    merchant,
    currency: "USD",
    printedGrandTotal: 20,
    lines: [
      { title: "Pine mug", quantity: 2, amount: 12, lineKind: "principal" },
      { title: "Oak tray", quantity: 1, amount: 8, lineKind: "principal" },
    ],
    payments: printedPayment
      ? [{ tender: "card", amount: 20, cardLastFour: "4242" }]
      : [],
    sourceReferences: {
      orderId: `Order # ${ORDER}`,
      orderedAt: "Order placed February 3, 2026",
      printedGrandTotal: "Grand total $20.00",
      lines: ["Pine mug Qty: 2 $12.00", "Oak tray Qty: 1 $8.00"],
      payments: printedPayment ? [RECEIPT_VISA] : [],
    },
  };
}

export function receiptPreparation(
  mailboxId: string,
  messageId: string,
  checksum: string,
  order: {
    stableOrderId: string;
    itemOperationId: string;
    vendorId?: string;
    extractionRevision?: string;
    candidate: ExtractedOrderCandidate;
  },
) {
  const { candidate, extractionRevision = "synthetic", ...identity } = order;
  return {
    orders: [
      {
        ...identity,
        source: {
          kind: "mail_message" as const,
          externalKey: `gmail:${mailboxId}:${messageId}`,
          checksum,
        },
        evidenceChecksum: checksum,
        extractionRevision,
        lineIds: ["mug", "tray"],
        extraction: { status: "ready" as const, candidate },
      },
    ],
  };
}

type Resolution =
  CommitPurchaseImportInput["resolutions"][number]["resolution"];

export function receiptCommit(
  prepared: ReturnType<typeof preparePurchaseImportOut.parse>,
  reason: string,
  resolve?: (lineId: string) => Resolution | undefined,
) {
  return {
    prepareOperationId: prepared.operationId,
    resolutions: prepared.orders.flatMap((order) =>
      order.lines
        .filter((line) => line.requiresProductResolution)
        .map((line) => ({
          stableOrderId: order.stableOrderId,
          stableLineId: line.stableLineId,
          resolution: resolve?.(line.stableLineId) ?? {
            kind: "unresolved" as const,
            reason,
          },
        })),
    ),
  };
}
