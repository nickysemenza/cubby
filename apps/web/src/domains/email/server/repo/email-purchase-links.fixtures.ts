import { eq } from "drizzle-orm";
import type { withTestDb } from "tooling/test/test-setup";

import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email, orderMailEvent } from "~/server/db/schema";

export async function syntheticEmailPurchaseLinkFixture(
  ctx: Pick<ReturnType<typeof withTestDb>, "db" | "actor">,
) {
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
  if (!event || !mail) throw new Error("Missing synthetic Email evidence");
  return { party, vendor, purchase, event, mail, checksum, original };
}
