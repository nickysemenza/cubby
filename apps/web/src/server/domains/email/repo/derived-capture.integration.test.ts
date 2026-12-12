import { emailRelationshipResult } from "@cubby/schemas/email-relationship-facts";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email, orderMailEvent } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { reconcileEmail } from "~/server/domains/email/repo/reconcile-email";
import { syntheticRetainedMail } from "~/server/domains/purchase-import/service/gmail/retained-mail.fixtures";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

describe("derived capture for the Email relationship declaration", () => {
  const ctx = withTestDb();
  it("refreshes after deleting a link Decision whose match comes from JSON", async () => {
    const queue = captureBackgroundQueue();
    try {
      const party = await insert(ctx.db, "ledgerParty", {
        name: "Synthetic link owner",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insert(ctx.db, "vendor", {
        name: "Synthetic link merchant",
      });
      const purchase = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYNTHETIC-ORDER",
      });
      const checksum = "e".repeat(64);
      const original = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-link-message",
        threadId: "synthetic-link-thread",
        sender: "orders@example.test",
        subject: "Synthetic order",
        receivedAt: new Date("2026-10-01T12:00:00Z"),
        rawChecksum: checksum,
        content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
      });
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: original.id,
          event: "placed",
          orderId: "SYNTHETIC-ORDER",
          sourceKey: "synthetic-link-event",
        })
        .returning();
      const [mail] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.orderMailId, original.id));
      if (!event || !mail) throw new Error("Synthetic mail fixture missing");
      const link = await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event.id,
          purchaseId: purchase.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
        },
        "automatic",
      );
      const read = async () => {
        const result = (
          await loadStoredDerived(
            ctx.db,
            "email",
            [mail.id],
            ["relationshipFacts"],
          )
        )
          .get(mail.id)
          ?.get("relationshipFacts");
        return {
          linked: emailRelationshipResult.parse(result?.value).linked,
          stale: result?.stale,
        };
      };
      await queue.drain(ctx.db);
      expect(queue.messages).toEqual([]);
      expect(await read()).toEqual({ linked: true, stale: false });
      await getDb(ctx.db).delete(decision).where(eq(decision.id, link.id));
      const captured = (await readCapturedWrites(ctx.db, 100)).some(
        (row) => row.table === "Decision",
      );
      const pending = await read();
      await queue.drain(ctx.db);
      const drained = await read();
      await reconcileEmail(ctx.db, mail.id);
      const reconciled = await read();
      expect({ captured, pending, drained, reconciled }).toEqual({
        captured: true,
        pending: { linked: true, stale: true },
        drained: { linked: false, stale: false },
        reconciled: { linked: false, stale: false },
      });
    } finally {
      queue.restore();
    }
  });
});
