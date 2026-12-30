import type { ActorContext } from "@cubby/schemas/context";
import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import { parseEntityId, vendorAccountId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  commitPurchaseImportInput,
  importExtractionOutcome,
  type PreparePurchaseImportInput,
  type preparedProductResolution,
} from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import type { Trade } from "@cubby/schemas/task-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  compactOrderMailHeaders,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  readRetainedMail,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  expense,
  financialTransactionAllocation,
  ledgerParty,
  orderMail,
  purchase,
  sourceOrderObservation,
  type vendor,
} from "~/server/db/schema";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { recordSourceOrderObservation } from "../repo/reconciliation-observations";
import { startImportRunFixture } from "../service/import-run.fixtures";
import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";

/**
 * The live member LedgerParty bound to `actor.userId` that a member's import
 * runs as, and the Vendor its orders name. Vendor fields are passed through
 * because merchant-name, sender and domain matching read them.
 */
export async function memberImportWorld(
  db: Database,
  actor: ActorContext,
  input: {
    memberName?: string;
    vendor?: Partial<Omit<typeof vendor.$inferInsert, "shortcode">>;
  } = {},
) {
  const party = await insertWithShortcode(db, "ledgerParty", {
    name: input.memberName ?? "Synthetic import member",
    kind: "member",
    userId: actor.userId,
  });
  // The default retained-mail sender (orders@shop.example) proves this Vendor.
  const seller = await insertWithShortcode(db, "vendor", {
    name: "Synthetic service merchant",
    website: "https://shop.example",
    ...input.vendor,
  });
  return { party, vendor: seller };
}

/** A Purchase the bank booked: one posted card charge, one unitemized line. */
export async function bookedChargeFixture(
  db: Database,
  actor: ActorContext,
  input: {
    party: Pick<typeof ledgerParty.$inferSelect, "id">;
    vendor: Pick<typeof vendor.$inferSelect, "id" | "name">;
    amount: number;
    date: string;
    own?: Partial<typeof purchase.$inferInsert>;
  },
) {
  const { party, vendor: seller, date } = input;
  const minor = moneyToMinor(input.amount);
  const card = await insertWithShortcode(db, "financialAccount", {
    name: "Synthetic card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
  });
  const paid = await seedBankTransaction(db, {
    accountId: card.id,
    kind: "purchase",
    status: "posted",
    amount: minor,
    transactionDate: date,
    postedDate: date,
    merchant: seller.name,
  });
  const [target] = await createPurchaseEventRecords(
    db,
    "purchase",
    [
      {
        vendorId: seller.id,
        date,
        purchaserOverrideId: party.id,
        ...input.own,
      },
    ],
    actor,
  );
  await getDb(db).insert(financialTransactionAllocation).values({
    transactionId: paid.id,
    purchaseId: target!.id,
    amountMinor: minor,
  });
  await createPurchaseEventRecords(
    db,
    "expense",
    [
      {
        purchaseId: target!.id,
        name: seller.name,
        cost: minor,
        date,
        lineBasis: "allocation",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        bookingTransactionCode: paid.shortcode,
      },
    ],
    actor,
  );
  return target!;
}

type HistoryLine = {
  title: string;
  amount: number;
  lineKind?: ExpenseLineKind;
};

/**
 * Drives one order-history capture through the real prepare/commit boundary
 * the browser agent uses. Each principal line resolves to a fresh Product so
 * the commit neither waits on review nor depends on product matching.
 */
export async function importOrderHistory(
  db: Database,
  actor: ActorContext,
  input: {
    ledgerPartyId: string;
    vendorAccountId: string;
    orderId: string;
    orderedAt: string;
    lines: readonly HistoryLine[];
    /** One hex digit; a new digit is a source refresh of the same order. */
    revision: string;
  },
) {
  const run = await startImportRunFixture(db, {
    ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
    vendorAccountId: vendorAccountId.parse(input.vendorAccountId),
    trigger: "manual",
  });
  const stableOrderId = `${input.orderId}-${input.revision}`.toLowerCase();
  const checksum = input.revision.repeat(64);
  const lineIds = input.lines.map(
    (_, index) => `${stableOrderId}:line-${index + 1}`,
  );
  const prepareOperationId = `prepare:${stableOrderId}`;
  await preparePurchaseImport(
    db,
    {
      _runExecution: {
        runId: run.id,
        operationId: prepareOperationId,
        itemOperationIds: [`item:${stableOrderId}`],
      },
      orders: [
        {
          stableOrderId,
          itemOperationId: `item:${stableOrderId}`,
          source: {
            kind: "vendor_export",
            externalKey: `history:order:${input.orderId}`,
            checksum,
          },
          evidenceChecksum: checksum,
          extractionRevision: "history@fixture-1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: input.orderId,
              orderedAt: input.orderedAt,
              merchant: "ForgeWear",
              currency: "USD",
              printedGrandTotal:
                input.lines.reduce(
                  (total, line) => total + Math.round(line.amount * 100),
                  0,
                ) / 100,
              lines: input.lines.map((line) => ({
                title: line.title,
                amount: line.amount,
                lineKind: line.lineKind ?? "principal",
              })),
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds,
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    },
    actor,
  );
  const resolutions = [];
  for (const [index, line] of input.lines.entries()) {
    if ((line.lineKind ?? "principal") !== "principal") continue;
    const created = await createProductFixture(
      db,
      makeProductInput({ name: `${line.title} ${stableOrderId}` }),
      actor,
    );
    resolutions.push({
      stableOrderId,
      stableLineId: lineIds[index],
      resolution: { kind: "existing", productId: created.id },
    });
  }
  const result = await commitPurchaseImport(
    db,
    commitPurchaseImportInput.parse({
      _runExecution: { runId: run.id, operationId: `commit:${stableOrderId}` },
      prepareOperationId,
      defaultTrade: "other",
      resolutions,
    }),
    actor,
  );
  return result.items[0];
}

/** Live Expense costs on a Purchase, in cents, sorted — the SUM(Expense.cost) view. */
export async function liveExpenseCents(db: Database, purchaseId: string) {
  const rows = await getDb(db)
    .select({ cost: expense.cost })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, parseEntityId("purchase", purchaseId)),
        notDeleted(expense),
      ),
    );
  return rows.map((row) => Number(row.cost ?? 0n)).sort((a, b) => a - b);
}

export async function purchasesForOrder(db: Database, orderId: string) {
  return getDb(db)
    .select({ id: purchase.id, shortcode: purchase.shortcode })
    .from(purchase)
    .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
}

/** A member's retained, related Email awaiting import. */
export async function retainedMailFixture(
  db: Database,
  input: Pick<RetainedMail, "ledgerPartyId" | "messageId"> & {
    id?: RetainedMail["id"];
    checksum: string;
    bodyText?: string;
    mailboxId?: string;
    vendorId?: RetainedMail["vendorId"];
    content?: RetainedMail["content"];
    sender?: RetainedMail["sender"];
    subject?: RetainedMail["subject"];
    receivedAt?: RetainedMail["receivedAt"];
    threadId?: RetainedMail["threadId"];
    historyId?: RetainedMail["historyId"];
    classificationVersion?: string;
    /** The order numbers Cubby's index found. Absent: it never read the mail. */
    orderKeys?: string[];
  },
) {
  const sender =
    input.sender === undefined ? "orders@shop.example" : input.sender;
  // Retained Gmail always carries addressing headers. Without named ones the
  // fixture is the vendor writing to the owner's sign-in address, which proves
  // the owner as purchaser.
  const [owner] = await getDb(db)
    .select({ email: user.email })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(eq(ledgerParty.id, input.ledgerPartyId))
    .limit(1);
  const rawContent = input.content ?? {
    snippet: null,
    bodyText: input.bodyText ?? `Synthetic ${input.messageId}`,
    bodyHtml: null,
  };
  const resolvedContent =
    rawContent.headers === undefined && sender && owner
      ? { ...rawContent, headers: { from: sender, to: owner.email } }
      : rawContent;
  const orderMailId = input.id ?? crypto.randomUUID();
  const contentObjectKey = orderMailContentKey(
    orderMailId,
    crypto.randomUUID(),
  );
  await putOrderMailContent(
    productionOrderMailContentStorage,
    contentObjectKey,
    resolvedContent,
  );
  const [mail] = await getDb(db)
    .insert(orderMail)
    .values({
      id: orderMailId,
      ledgerPartyId: input.ledgerPartyId,
      vendorId: input.vendorId,
      rawChecksum: input.checksum,
      contentObjectKey,
      hasRetainedText: hasRetainedMailText(resolvedContent),
      hasRetainedBody: hasRetainedMailBody(resolvedContent),
      headers: compactOrderMailHeaders(resolvedContent.headers),
    })
    .returning();
  if (!mail) throw new Error("Synthetic mail fixture did not persist");
  await insertWithShortcode(db, "email", {
    ledgerPartyId: input.ledgerPartyId,
    mailboxId: input.mailboxId ?? "synthetic-mailbox",
    messageId: input.messageId,
    sender,
    subject:
      input.subject === undefined
        ? `Synthetic ${input.messageId}`
        : input.subject,
    receivedAt:
      input.receivedAt === undefined
        ? new Date("2026-09-20T18:00:00Z")
        : input.receivedAt,
    threadId: input.threadId,
    historyId: input.historyId,
    checksum: mail.rawChecksum,
    classification: "related",
    classificationVersion: input.classificationVersion ?? "synthetic-v1",
    status: "pending",
    orderMailId: mail.id,
    ...(input.orderKeys && {
      orderKeys: input.orderKeys,
      mailKeysChecksum: mail.rawChecksum,
    }),
  });
  const [retained] = await readRetainedMail(db, {
    ledgerPartyIds: [input.ledgerPartyId],
    orderMailIds: [mail.id],
  });
  if (!retained) throw new Error("Synthetic retained Email did not persist");
  return retained;
}

/** A real immutable capture for an already imported Purchase in integrity fixtures. */
export async function sourceOrderObservationFixture(
  db: Database,
  input: Pick<
    typeof sourceOrderObservation.$inferInsert,
    "sourceClaimId" | "orderKey" | "purchaseId" | "vendorId"
  > &
    Partial<
      Pick<
        typeof sourceOrderObservation.$inferInsert,
        "runId" | "primaryDocumentImageId" | "screenshotImageId"
      >
    >,
) {
  return withTransaction(db, (tx) =>
    recordSourceOrderObservation(
      tx,
      {
        sourceClaimId: input.sourceClaimId,
        orderKey: input.orderKey,
        purchaseId: input.purchaseId,
      },
      {
        vendorId: input.vendorId,
        runId: input.runId ?? null,
        source: {
          kind: "vendor_export",
          externalKey: "synthetic:integrity-observation",
          checksum: "a".repeat(64),
        },
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: input.orderKey,
            orderedAt: "2026-09-01T18:00:00Z",
            merchant: "Synthetic integrity vendor",
            currency: "USD",
            printedGrandTotal: null,
            lines: [],
            payments: [],
            allShipmentsDelivered: false,
          },
        }),
        primaryDocumentImageId: input.primaryDocumentImageId ?? null,
        screenshotImageId: input.screenshotImageId ?? null,
      },
    ),
  );
}

export const mailSource = (mail: RetainedMail) => ({
  kind: "mail_message" as const,
  externalKey: `gmail:${mail.mailboxId}:${mail.messageId}`,
  checksum: mail.rawChecksum,
});

type PreparedOrder = PreparePurchaseImportInput["orders"][number];

/**
 * One order of a member import. Principal lines default to `expense_only`
 * for services and `unresolved` otherwise. `resolutions[i]` overrides line i.
 */
export type MemberImportOrder = Pick<
  PreparedOrder,
  | "stableOrderId"
  | "vendorId"
  | "vendor"
  | "targetPurchaseId"
  | "purchaser"
  | "distinctFromPurchases"
  | "source"
> &
  Partial<Pick<PreparedOrder, "primaryDocumentImageId">> & {
    extraction: PreparedOrder["extraction"];
    resolutions?: ReadonlyArray<
      z.infer<typeof preparedProductResolution> | undefined
    >;
  };

/**
 * A member's own `purchase_import.prepare` (which opens its file_import Run)
 * and the matching commit input; `commit()` runs that commit.
 */
export async function prepareMemberImport(
  db: Database,
  actor: ActorContext,
  input: {
    key: string;
    orders: readonly MemberImportOrder[];
    defaultTrade?: Trade;
  },
) {
  const orders = input.orders.map((order) => {
    const lines = order.extraction.candidate?.lines ?? [];
    const lineIds = lines.map(
      (_, index) => `${order.stableOrderId}:line-${index + 1}`,
    );
    return { order, lines, lineIds };
  });
  const prepareOperationId = `prepare:${input.key}`;
  const prepared = await preparePurchaseImport(
    db,
    {
      _runExecution: { operationId: prepareOperationId },
      orders: orders.map(({ order, lineIds }) => ({
        stableOrderId: order.stableOrderId,
        itemOperationId: `item:${order.stableOrderId}`,
        vendorId: order.vendorId,
        vendor: order.vendor,
        targetPurchaseId: order.targetPurchaseId,
        purchaser: order.purchaser,
        distinctFromPurchases: order.distinctFromPurchases,
        source: order.source,
        evidenceChecksum: order.source.checksum,
        extractionRevision: "synthetic@1",
        extraction: order.extraction,
        lineIds,
        primaryDocumentImageId: order.primaryDocumentImageId ?? null,
        screenshotImageId: null,
      })),
    },
    actor,
  );
  const commitInput = commitPurchaseImportInput.parse({
    _runExecution: { run: prepared.runId, operationId: `commit:${input.key}` },
    prepareOperationId,
    defaultTrade: input.defaultTrade,
    resolutions: orders.flatMap(({ order, lines, lineIds }) =>
      lines.flatMap((line, index) => {
        const resolution =
          order.resolutions?.[index] ??
          (line.lineKind === "principal"
            ? line.costType === "services"
              ? { kind: "expense_only" as const }
              : {
                  kind: "unresolved" as const,
                  reason: "Synthetic item has no confirmed Product.",
                }
            : undefined);
        return resolution
          ? [
              {
                stableOrderId: order.stableOrderId,
                stableLineId: lineIds[index],
                resolution,
              },
            ]
          : [];
      }),
    ),
  });
  return {
    prepared,
    commitInput,
    commit: () => commitPurchaseImport(db, commitInput, actor),
  };
}

/** Seed a live member LedgerParty with actor.userId before this real member prepare/commit boundary. */
export async function memberImport(
  db: Database,
  actor: ActorContext,
  input: Parameters<typeof prepareMemberImport>[2],
) {
  const preparation = await prepareMemberImport(db, actor, input);
  return { ...preparation, committed: await preparation.commit() };
}

export async function admitMailRunFixture(
  ctx: { db: Database; actor: ActorContext },
  party: {
    id: RetainedMail["ledgerPartyId"];
    name: string;
    shortcode: string;
  },
  sources: readonly RetainedMail[],
) {
  const owner = await insertWithShortcode(ctx.db, "run", {
    purpose: "mail_import",
    coordinatorModel: coordinatorModelFor("mail_import"),
    status: "running",
    trigger: "discovery",
    ledgerPartyId: party.id,
    actorUserId: ctx.actor.userId,
    actorName: party.name,
    actorEmail: "synthetic@example.test",
    actorLedgerPartyShortcode: party.shortcode,
    actorLedgerPartyName: party.name,
    actorLedgerPartyKind: "member",
    input: mailResearchRunInput.parse({
      kind: "mail_research",
      sources: sources.map((source) => ({
        orderMailId: source.id,
        checksum: source.rawChecksum,
      })),
    }),
  });
  await getDb(ctx.db)
    .update(emailTable)
    .set({ runId: owner.id, status: "researching" })
    .where(
      inArray(
        emailTable.orderMailId,
        sources.map((source) => source.id),
      ),
    );
  const pi: ActorContext = { ...ctx.actor, runId: owner.id };
  return { owner, pi };
}
