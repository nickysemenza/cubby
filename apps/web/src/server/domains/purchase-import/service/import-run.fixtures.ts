import type { ActorContext } from "@cubby/schemas/context";
import {
  runEntityId,
  type LedgerPartyId,
  type VendorAccountId,
} from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import {
  importWriterInput,
  type RunTrigger,
} from "@cubby/schemas/purchase-import";
import { and, eq, isNull } from "drizzle-orm";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  email,
  orderMail,
  purchase as purchaseTable,
  recordKey,
  evidenceBinding,
  entityExternalId,
  externalSource,
  importSourceClaim,
  importSourceOrder,
  ledgerParty,
  vendor as vendorTable,
  vendorAccount,
} from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { actorSnapshot } from "~/server/domains/run/repo/ensure-run";
import {
  createImageFixture,
  createProductFixture,
  insertEntityAttachments,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

/**
 * A member's running import Run for one Vendor account: what a member's own
 * `purchase_import.prepare` opens, pinned to an account so writer tests can
 * exercise account-scoped Purchases and settlement.
 */
export async function startImportRunFixture(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorAccountId: VendorAccountId;
    trigger?: RunTrigger;
  },
) {
  const [account] = await getDb(db)
    .select({ vendorId: vendorAccount.vendorId, userId: ledgerParty.userId })
    .from(vendorAccount)
    .innerJoin(ledgerParty, eq(ledgerParty.id, vendorAccount.ledgerPartyId))
    .where(
      and(
        eq(vendorAccount.id, input.vendorAccountId),
        eq(vendorAccount.ledgerPartyId, input.ledgerPartyId),
      ),
    )
    .limit(1);
  if (!account?.userId)
    throw new Error("Import fixture account has no member owner");
  const snapshot = await actorSnapshot(getDb(db), account.userId);
  const row = await insertWithShortcode(db, "run", {
    id: runEntityId.parse(crypto.randomUUID()),
    ledgerPartyId: input.ledgerPartyId,
    actorUserId: account.userId,
    actorName: snapshot.actorName,
    actorEmail: snapshot.actorEmail,
    actorLedgerPartyShortcode: snapshot.ledgerPartyShortcode,
    actorLedgerPartyName: snapshot.ledgerPartyName,
    actorLedgerPartyKind: snapshot.ledgerPartyKind,
    purpose: "file_import",
    trigger: input.trigger ?? "manual",
    status: "running",
    vendorAccountId: input.vendorAccountId,
    vendorId: account.vendorId,
    cause: "member_request",
    attempt: 1,
  });
  return {
    id: row.id,
    publicId: row.shortcode,
    status: row.status,
    dispatchEventId: row.dispatchEventId,
    created: true,
  };
}

/**
 * A member's running Pi Mail import Run with a live dispatch identity: the
 * coordinator lifecycle subject (dispatch, acknowledgement, pause/resume,
 * settlement, expiry) without admitting retained mail.
 *
 * Public Run controls need the complete actor snapshot, agent session and
 * dispatch identity; copy attribution from an owned admitted scope rather
 * than inventing a minimally attributed row. A cloned Run mints its own UUID,
 * shortcode, dispatch event and agent session. A dispatch-failed Run takes the
 * public `abort` action; `cancel` applies only to active Runs.
 */
export async function startAgentRunFixture(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    status?: "running" | "paused_auth" | "dispatch_failed";
  },
) {
  const [party] = await getDb(db)
    .select({ userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(eq(ledgerParty.id, input.ledgerPartyId))
    .limit(1);
  if (!party?.userId)
    throw new Error("Agent Run fixture party has no member owner");
  const snapshot = await actorSnapshot(getDb(db), party.userId);
  const id = runEntityId.parse(crypto.randomUUID());
  const row = await insertWithShortcode(db, "run", {
    id,
    ledgerPartyId: input.ledgerPartyId,
    actorUserId: party.userId,
    actorName: snapshot.actorName,
    actorEmail: snapshot.actorEmail,
    actorLedgerPartyShortcode: snapshot.ledgerPartyShortcode,
    actorLedgerPartyName: snapshot.ledgerPartyName,
    actorLedgerPartyKind: snapshot.ledgerPartyKind,
    purpose: "mail_import",
    trigger: "discovery",
    status: input.status ?? "running",
    channel: "system",
    cause: "source_discovered",
    dispatchEventId: crypto.randomUUID(),
    agentSessionId: importRunAgentIdentity(id, "mail_import"),
  });
  return {
    id: row.id,
    publicId: row.shortcode,
    status: row.status,
    dispatchEventId: row.dispatchEventId,
    agentSessionId: row.agentSessionId,
    created: true,
  };
}

/**
 * A completed member Mail import Run that wrote one Purchase with one
 * Product-linked Expense. By default the write is source-owned (an accepted
 * mail source claim and order association); `auditLogged` instead records the
 * Purchase only in the audit log, the shape predecessor audit recovery reads.
 */
export async function importedPurchaseFixture(
  db: Database,
  actor: ActorContext,
  options: {
    auditLogged?: boolean;
    complete?: boolean;
    party?: typeof ledgerParty.$inferSelect;
    vendor?: typeof vendorTable.$inferSelect;
    orderId?: string;
  } = {},
) {
  const party =
    options.party ??
    (await insertWithShortcode(db, "ledgerParty", {
      name: "Example import owner",
      kind: "member",
      userId: actor.userId,
    }));
  const parent = await insertWithShortcode(db, "run", {
    purpose: "mail_import",
    trigger: "manual",
    status: "completed",
    ledgerPartyId: party.id,
    actorUserId: actor.userId,
    actorName: party.name,
    actorEmail: "import@example.test",
    actorLedgerPartyShortcode: party.shortcode,
    actorLedgerPartyName: party.name,
    actorLedgerPartyKind: "member",
  });
  const vendor =
    options.vendor ??
    (await insertWithShortcode(db, "vendor", {
      name: "Example offline seller",
      website: null,
    }));
  const order = await createPurchaseEventRecord(db, "purchase", {
    vendorId: vendor.id,
    orderId: options.orderId ?? "SYNTHETIC-ORDER",
    date: "2026-09-01",
  });
  const item = await createProductFixture(
    db,
    makeProductInput({
      name: "Example ordered small device",

      model: "Q-17",
    }),
    actor,
  );
  await createPurchaseEventRecord(db, "expense", {
    lineKind: "principal",
    name: "Small Q-17 device",
    purchaseId: order.id,
    productId: item.entityId,
    cost: 2400n,
    date: "2026-09-01",
    costType: "materials",
    trade: "other",
    productQuantity: 1,
  });
  let association: typeof importSourceOrder.$inferSelect | null = null;
  if (options.auditLogged) {
    await getDb(db)
      .delete(auditLog)
      .where(
        and(
          eq(auditLog.entityId, item.entityId),
          eq(auditLog.action, "create"),
        ),
      );
    await getDb(db).insert(auditLog).values({
      entityKind: "purchase",
      entityId: order.id,
      action: "create",
      channel: "mcp",
      userId: actor.userId,
      runId: parent.id,
    });
  } else {
    const [source] = await getDb(db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: party.id,
        kind: "mail_message",
        externalKey: "synthetic-mail-receipt",
        checksum: "a".repeat(64),
        firstRunId: parent.id,
        lastRunId: parent.id,
      })
      .returning();
    if (!source) throw new Error("Synthetic source missing");
    const [row] = await getDb(db)
      .insert(importSourceOrder)
      .values({
        sourceClaimId: source.id,
        orderKey: "SYNTHETIC-ORDER",
        purchaseId: order.id,
        checksum: source.checksum,
        outputFingerprint: "b".repeat(64),
      })
      .returning();
    if (!row) throw new Error("Synthetic order association missing");
    association = row;
  }
  if (options.complete) {
    const category = await insertWithShortcode(db, "productCategory", {
      name: "Example devices",
    });
    await holdFieldsValues("product", { categoryId: category.id }).settle(
      db,
      actor,
      item.entityId,
    );
    await getDb(db)
      .insert(externalSource)
      .values({ slug: "example-seller", label: "Example seller" });
    await getDb(db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: item.entityId,
      source: "example-seller",
      kind: "retailer_sku",
      externalId: "SMALL-17",
      isPrimary: true,
    });
    const photo = await createImageFixture(db, "imported-product-cover", {
      source: "own",
    });
    await insertEntityAttachments(db, {
      entityId: item.entityId,
      imageId: photo.id,
      purpose: "item",
      sortOrder: 0,
    });
  }
  const retainSource = async (originalId: typeof orderMail.$inferSelect.id) => {
    if (!association) throw new Error("Synthetic accepted association missing");
    return retainAcceptedSourceFixture(db, association.id, originalId);
  };
  return { party, parent, order, item, association, retainSource };
}

/** Adopt a retained synthetic accepted association without inventing extraction. */
export async function retainAcceptedSourceFixture(
  db: Database,
  sourceOrderId: typeof importSourceOrder.$inferSelect.id,
  originalId: typeof orderMail.$inferSelect.id,
) {
  const [accepted] = await getDb(db)
    .select()
    .from(importSourceOrder)
    .where(eq(importSourceOrder.id, sourceOrderId))
    .limit(1);
  if (!accepted?.purchaseId)
    throw new Error("Synthetic accepted association missing");
  const [purchase] = await getDb(db)
    .select()
    .from(purchaseTable)
    .where(eq(purchaseTable.id, accepted.purchaseId));
  if (!purchase?.vendorId)
    throw new Error("Synthetic accepted Purchase Vendor missing");
  const [claim] = await getDb(db)
    .select()
    .from(importSourceClaim)
    .where(eq(importSourceClaim.id, accepted.sourceClaimId))
    .limit(1);
  if (!claim) throw new Error("Synthetic accepted source missing");
  const [root] = claim.canonicalClaimId
    ? await getDb(db)
        .select()
        .from(importSourceClaim)
        .where(eq(importSourceClaim.id, claim.canonicalClaimId))
        .limit(1)
    : [claim];
  const [message] = await getDb(db)
    .select()
    .from(email)
    .where(eq(email.orderMailId, originalId));
  const [owner] = await getDb(db)
    .select()
    .from(recordKey)
    .where(
      and(
        eq(recordKey.entity, "purchase"),
        eq(recordKey.entityId, accepted.purchaseId),
        isNull(recordKey.mergedAt),
      ),
    );
  if (!root || !message || !owner)
    throw new Error("Synthetic accepted source owner missing");
  const { appendOrderEvidence } =
    await import("~/server/domains/purchase-money/repo/order-evidence");
  const [fact] = await appendOrderEvidence(db, [
    {
      input: importWriterInput.parse({
        runId: root.firstRunId,
        ledgerPartyId: root.ledgerPartyId,
        vendorId: purchase.vendorId,
        vendorAccountId: null,
        source: {
          kind: root.kind,
          externalKey: root.externalKey,
          checksum: accepted.checksum,
        },
        extraction: {
          status: "unreadable",
          detail: "Synthetic retained identity has no captured extraction",
        },
        primaryDocumentImageId: null,
        screenshotImageId: null,
      }),
      orderKey: accepted.orderKey,
      emailId: message.id,
      retainedSubject: {
        sourceClaimId: claim.id,
        purchaseId: accepted.purchaseId,
      },
    },
  ]);
  if (!fact) throw new Error("Synthetic accepted capture missing");
  await getDb(db)
    .insert(evidenceBinding)
    .values({
      factKind: "orderObservation",
      factId: fact.id,
      basis: "baseline",
      eventKey: owner.scopeKey,
      scopeKind: owner.scopeKind,
      scopeKey: owner.scopeKey,
    })
    .onConflictDoNothing();
  const { reconcileEmail } =
    await import("~/server/domains/email/repo/reconcile-email");
  await reconcileEmail(db, message.id);
  return fact;
}
