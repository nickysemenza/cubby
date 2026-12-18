import type { Page } from "@playwright/test";
import type * as schemaTypes from "~/server/db/schema";
import type { OrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import { openFixtureDb, ensureMemberParty } from "./core";

export function e2eMailContentStorage(
  objectStorageUrl: string,
): OrderMailContentStorage {
  const urlFor = (key: string) =>
    `${objectStorageUrl}/e2e-bucket/${encodeURIComponent(key)}`;
  return {
    async put(key, body, contentType) {
      const res = await fetch(urlFor(key), {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: new Uint8Array(body),
      });
      if (!res.ok) {
        throw new Error(`Synthetic mail content PUT failed: ${res.status}`);
      }
    },
    async get(key) {
      const res = await fetch(urlFor(key), { method: "GET" });
      if (!res.ok) {
        throw new Error(`Synthetic mail content GET failed: ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async delete(key) {
      const res = await fetch(urlFor(key), { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        throw new Error(`Synthetic mail content DELETE failed: ${res.status}`);
      }
    },
  };
}

/**
 * A synthetic recognized email with one Purchase suggestion: its total and
 * date match a Purchase that has no order number. An exact order number would
 * link automatically instead of waiting for review.
 */
export async function seedVendorMailReviewPrerequisite(
  page: Page,
  name: string,
  objectStorageUrl: string,
) {
  const [
    db,
    member,
    { sha256Hex },
    schema,
    { getDb },
    { insertFieldsFixture: insertWithShortcode },
    { orderMailContentKey, putOrderMailContent },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    import("@cubby/schemas/values/sha256"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/server/ai/fields/fields.fixtures"),
    import("~/domains/mail/server/repo/order-mail-content-storage"),
  ]);
  const vendor = await insertWithShortcode(db, "vendor", { name });
  const purchase = await insertWithShortcode(db, "purchase", {
    vendorId: vendor.id,
    orderId: null,
    date: "2026-09-10",
    statedTotal: 4800n,
  });
  await insertWithShortcode(db, "purchase", {
    vendorId: vendor.id,
    orderId: "SYN-OTHER-2002",
    date: "2026-09-09",
    statedTotal: 1900n,
  });
  await insertWithShortcode(db, "purchase", {
    vendorId: vendor.id,
    orderId: "SYN-OTHER-3003",
    date: "2026-09-08",
    statedTotal: 4800n,
  });
  const bodyText =
    "Synthetic Outfitters. Order SYN-ORDER-1001. Printed total 48 USD.";
  const checksum = await sha256Hex(bodyText);
  const metadata = {
    mailboxId: `synthetic-review-mailbox-${member.id}`,
    messageId: `synthetic-message-${crypto.randomUUID()}`,
    threadId: `synthetic-thread-${crypto.randomUUID()}`,
    sender: "Synthetic Outfitters <orders@example.test>",
    subject: "Synthetic order receipt",
    receivedAt: new Date("2026-09-10T15:00:00.000Z"),
  };
  const orderMailId = crypto.randomUUID();
  const contentObjectKey = orderMailContentKey(
    orderMailId,
    crypto.randomUUID(),
  );
  await putOrderMailContent(
    e2eMailContentStorage(objectStorageUrl),
    contentObjectKey,
    { bodyText, bodyHtml: null, snippet: null },
  );
  const [mail] = await getDb(db)
    .insert(schema.orderMail)
    .values({
      id: orderMailId,
      ledgerPartyId: member.id,
      contentObjectKey,
      hasRetainedText: true,
      hasRetainedBody: true,
      vendorId: vendor.id,
      rawChecksum: checksum,
    })
    .returning();
  if (!mail) throw new Error("Synthetic mail was not saved");
  await getDb(db)
    .insert(schema.orderMailEvent)
    .values({
      orderMailId: mail.id,
      event: "placed",
      orderId: "SYN-ORDER-1001",
      amount: 48,
      currency: "USD",
      sourceKey: `classified:${checksum}:0`,
    });
  await insertWithShortcode(db, "email", {
    ledgerPartyId: member.id,
    ...metadata,
    orderMailId: mail.id,
    checksum,
    classification: "uncertain",
    classificationVersion: "synthetic-review/v1",
    status: "pending",
  });
  return { vendor, purchase, mail: { ...mail, ...metadata } };
}

/** Saved originals with an actual body checksum and shared mailbox ledger. */
export async function seedUnimportedOrderMail(
  page: Page,
  name: string,
  objectStorageUrl: string,
  count = 1,
) {
  const [
    db,
    member,
    { sha256Hex },
    schema,
    { getDb },
    { insertFieldsFixture: insertWithShortcode },
    { compactOrderMailHeaders, orderMailContentKey, putOrderMailContent },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    import("@cubby/schemas/values/sha256"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/server/ai/fields/fields.fixtures"),
    import("~/domains/mail/server/repo/order-mail-content-storage"),
  ]);
  const storage = e2eMailContentStorage(objectStorageUrl);
  const domain = `herbs-${crypto.randomUUID()}.test`;
  const vendor = await insertWithShortcode(db, "vendor", {
    name,
    website: `https://${domain}`,
  });
  const recipient = process.env.E2E_TEST_USER_EMAIL;
  if (!recipient) throw new Error("Synthetic confirmation needs its recipient");
  const itemTitle = `Synthetic herb packet from ${name}`;
  const events: Array<{
    eventId: string;
    orderMailId: typeof schemaTypes.orderMail.$inferSelect.id;
    /** The Email's EML- code, the identity purchase_import.email_import selects by. */
    emailId: string;
    checksum: string;
    orderId: string;
  }> = [];
  for (let index = 1; index <= count; index += 1) {
    const orderId = `SYN-CONFIRM-${index}`;
    const bodyText = `${name}. Order ${orderId}. ${itemTitle}, SKU HERB-1, qty 1, $5.00. Ordered 2026-09-10. Grand total $5.00 USD.`;
    const checksum = await sha256Hex(bodyText);
    const metadata = {
      mailboxId: `synthetic-mailbox-${member.id}`,
      messageId: `synthetic-confirmation-${crypto.randomUUID()}`,
      sender: `orders@${domain}`,
      subject:
        index === 1
          ? "Synthetic itemized confirmation"
          : `Synthetic itemized confirmation ${index}`,
      receivedAt: new Date("2026-09-10T15:00:00Z"),
    };
    const orderMailId = crypto.randomUUID();
    const contentObjectKey = orderMailContentKey(
      orderMailId,
      crypto.randomUUID(),
    );
    const content = {
      snippet: null,
      bodyHtml: null,
      bodyText,
      headers: { to: recipient },
    };
    await putOrderMailContent(storage, contentObjectKey, content);
    const [mail] = await getDb(db)
      .insert(schema.orderMail)
      .values({
        id: orderMailId,
        ledgerPartyId: member.id,
        vendorId: vendor.id,
        rawChecksum: checksum,
        contentObjectKey,
        hasRetainedText: true,
        hasRetainedBody: true,
        headers: compactOrderMailHeaders(content.headers),
      })
      .returning();
    if (!mail) throw new Error("Synthetic confirmation was not saved");
    const email = await insertWithShortcode(db, "email", {
      ledgerPartyId: member.id,
      ...metadata,
      checksum,
      classification: "related",
      classificationVersion: "synthetic-positive-source-v1",
      status: "pending",
      orderMailId: mail.id,
    });
    const [event] = await getDb(db)
      .insert(schema.orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "placed",
        orderId,
        amount: 5,
        currency: "USD",
        sourceKey: `synthetic:${mail.id}`,
      })
      .returning();
    if (!event) throw new Error("Synthetic event was not saved");
    events.push({
      eventId: event.id,
      orderMailId: mail.id,
      emailId: email.shortcode,
      checksum,
      orderId,
    });
  }
  const [first] = events;
  if (!first) throw new Error("Synthetic confirmation was not seeded");
  return {
    vendor,
    member,
    itemTitle,
    eventId: first.eventId,
    checksum: first.checksum,
    events,
  };
}
