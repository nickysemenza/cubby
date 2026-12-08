import { buildActorContext } from "@cubby/schemas/context";
import { emailRelationshipResult } from "@cubby/schemas/email-relationship-facts";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { decision, scopeDirty } from "~/server/db/kernel-schema";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import {
  email,
  orderMailEvent,
  financialTransactionAllocation,
  expense,
} from "~/server/db/schema";
import { emailLinkDecisionsRead } from "~/server/domains/email/repo/email-decision-sql";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { decideEmailPurchase } from "~/server/domains/email/repo/email-purchase-decision";
import {
  emailPurchaseChoiceBasis,
  emailInScopeSql,
  emailLinkStateSql,
  cachedEmailLinkedSql,
} from "~/server/domains/email/repo/email-purchase-links";
import { emailPredictionEvidence } from "~/server/domains/email/repo/email-state";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import { syntheticRetainedMail } from "~/server/domains/purchase-import/service/gmail/retained-mail.fixtures";
import {
  mergePurchases,
  deletePurchases,
} from "~/server/domains/purchase/repo/purchase";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { append, decide, reconcileNow } from "~/server/kernel/api";
import { evidenceRow, recordSubject } from "~/server/kernel/declare";

describe("Email Purchase link decisions", () => {
  const ctx = withTestDb();
  async function fixture() {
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
  async function facts(id: string) {
    await reconcileNow(ctx.db, [{ kind: "emailState", key: id }]);
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailReadSnapshot)
      .where(eq(emailReadSnapshot.entityId, id));
    return emailRelationshipResult.parse(row?.relationshipFacts);
  }
  const command = async (
    f: Awaited<ReturnType<typeof fixture>>,
    choice: "linked" | "dismissed",
    targetShortcode = f.purchase.shortcode,
  ) => {
    const targetId = await resolveOrThrow(ctx.db, "purchase", targetShortcode);
    const events = await getDb(ctx.db)
      .select({ id: orderMailEvent.id })
      .from(orderMailEvent)
      .where(
        and(
          eq(orderMailEvent.orderMailId, f.original.id),
          isNull(orderMailEvent.supersededAt),
        ),
      );
    const event = events[0];
    if (!event) throw new Error("Synthetic order event missing");
    return {
      id: parseShortcodeFor("email", f.mail.shortcode),
      purchaseId: parseShortcodeFor("purchase", targetShortcode),
      choiceBasis: emailPurchaseChoiceBasis({
        emailId: f.mail.id,
        purchaseId: targetId,
        eventId: event.id,
        decisionId: null,
      }),
      expectedChecksum: f.checksum,
      decision: choice,
    };
  };

  it("persists a member link across new evidence without creating spending", async () => {
    const f = await fixture();
    const scope = { kind: "purchase", purchaseId: f.purchase.id } as const;
    const scoped = () =>
      getDb(ctx.db)
        .select({
          matched: emailInScopeSql(scope),
          state: emailLinkStateSql(scope),
          linked: cachedEmailLinkedSql(),
          vendor: emailInScopeSql({ kind: "vendor", vendorId: f.vendor.id }),
        })
        .from(email)
        .where(eq(email.id, f.mail.id));
    await getDb(ctx.db)
      .delete(emailReadSnapshot)
      .where(eq(emailReadSnapshot.entityId, f.mail.id));
    expect(await scoped()).toEqual([
      { matched: null, state: null, linked: null, vendor: true },
    ]);
    await decideEmailPurchase(ctx.db, await command(f, "linked"), ctx.actor);
    expect(await facts(f.mail.id)).toMatchObject({
      linked: true,
      linkState: "linked",
      purchaseLinks: [{ purchaseId: f.purchase.shortcode, state: "linked" }],
    });
    expect(await scoped()).toEqual([
      { matched: true, state: "linked", linked: true, vendor: true },
    ]);
    const [receipt] = await getDb(ctx.db)
      .select()
      .from(emailLinkDecisionsRead)
      .where(eq(emailLinkDecisionsRead.emailId, f.mail.id));
    if (!receipt) throw new Error("Missing synthetic link receipt");
    const [stored] = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.id, receipt.id));
    if (!stored) throw new Error("Missing synthetic decision");
    await getDb(ctx.db)
      .insert(decision)
      .values({
        ...stored,
        id: "12345678-1234-f234-1234-123456789abc",
        at: new Date(stored.at.getTime() + 1),
      });
    await reconcileNow(ctx.db, [{ kind: "emailState", key: f.mail.id }]);
    expect((await facts(f.mail.id)).facts).toContainEqual(
      expect.objectContaining({
        decisionId: "12345678-1234-f234-1234-123456789abc",
      }),
    );
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ supersededAt: new Date() })
      .where(eq(orderMailEvent.id, f.event.id));
    await getDb(ctx.db).insert(orderMailEvent).values({
      orderMailId: f.original.id,
      event: "shipped",
      orderId: "SYNTHETIC-OTHER",
      sourceKey: "synthetic-new-event",
    });
    expect(await facts(f.mail.id)).toMatchObject({
      linked: true,
      purchaseLinks: [{ purchaseId: f.purchase.shortcode, state: "linked" }],
    });
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", f.purchase.shortcode)],
      ctx.actor,
    );
    expect(await scoped()).toEqual([
      { matched: false, state: "none", linked: false, vendor: true },
    ]);
    expect(
      (await getDb(ctx.db).select().from(emailLinkDecisionsRead))[0],
    ).toMatchObject({ active: false });
    const replacement = await insert(ctx.db, "purchase", {
      vendorId: f.vendor.id,
      orderId: "SYNTHETIC-REPLACEMENT",
    });
    await decideEmailPurchase(
      ctx.db,
      {
        ...(await command(f, "linked", replacement.shortcode)),
      },
      ctx.actor,
    );
    expect(await facts(f.mail.id)).toMatchObject({
      linked: true,
      purchaseLinks: [{ purchaseId: replacement.shortcode, state: "linked" }],
    });
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
    expect(
      await getDb(ctx.db).select().from(financialTransactionAllocation),
    ).toEqual([]);
  });
  // A Member session's or Pi's link is Cubby's work; only a member's own
  // review reads as a member decision.
  it("labels an agent link as agent work and a member's link as the member's", async () => {
    const f = await fixture();
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: f.event.id,
        purchaseId: f.purchase.id,
        decision: "linked",
        evidenceChecksum: f.checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
    const link = { purchaseId: f.purchase.shortcode, state: "linked" };
    const agentFacts = await facts(f.mail.id);
    expect(agentFacts).toMatchObject({
      purchaseLinks: [{ ...link, proposedBy: "agent" }],
    });
    const [agentLink] = agentFacts.purchaseLinks;
    await decideEmailPurchase(
      ctx.db,
      {
        ...(await command(f, "linked")),
        choiceBasis: agentLink!.choiceBasis!,
      },
      ctx.actor,
    );
    expect(await facts(f.mail.id)).toMatchObject({
      purchaseLinks: [{ ...link, proposedBy: "member" }],
    });
  });
  it("keeps a dismissal when exact matching evidence reruns, and allows a later member link", async () => {
    const f = await fixture();
    await decideEmailPurchase(ctx.db, await command(f, "dismissed"), ctx.actor);
    expect(await facts(f.mail.id)).toMatchObject({
      linked: false,
      linkState: "dismissed",
    });
    const survivor = await insert(ctx.db, "purchase", {
      vendorId: f.vendor.id,
    });
    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", survivor.shortcode),
        mergeIds: [parseShortcodeFor("purchase", f.purchase.shortcode)],
      },
      ctx.actor,
    );
    expect(
      (await getDb(ctx.db).select().from(emailLinkDecisionsRead))[0],
    ).toMatchObject({
      purchaseId: survivor.id,
      decision: "dismissed",
      active: true,
    });
    const [dismissedLink] = (await facts(f.mail.id)).purchaseLinks;
    const survivorCommand = {
      ...(await command(f, "linked", survivor.shortcode)),
      choiceBasis: dismissedLink!.choiceBasis!,
    };
    await decideEmailPurchase(ctx.db, survivorCommand, ctx.actor);
    const survivorFacts = await facts(f.mail.id);
    expect(survivorFacts).toMatchObject({
      linked: true,
      linkState: "linked",
    });
    await decideEmailPurchase(
      ctx.db,
      {
        ...survivorCommand,
        choiceBasis: survivorFacts.purchaseLinks[0]!.choiceBasis!,
        decision: "dismissed",
      },
      ctx.actor,
    );
    expect(await facts(f.mail.id)).toMatchObject({
      linked: false,
      linkState: "dismissed",
    });
  });
  it("keeps a dismissal on its event when another Email now holds the original, alone or batched", async () => {
    const f = await fixture();
    const dismissal = await publishEmailLinkDecision(ctx.db, {
      eventId: f.event.id.toUpperCase(),
      purchaseId: f.purchase.id,
      decision: "dismissed",
      evidenceChecksum: f.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: null,
    });
    const [stored] = await getDb(ctx.db)
      .select({ value: decision.value })
      .from(decision)
      .where(eq(decision.id, dismissal.id));
    expect(stored?.value).toMatchObject({ eventId: f.event.id });
    const other = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.party.id,
      vendorId: f.vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-holder-message",
      threadId: "synthetic-holder-thread",
      sender: "orders@example.test",
      subject: "Synthetic order copy",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: "d".repeat(64),
      content: { bodyText: "Synthetic copy", bodyHtml: null, snippet: null },
    });
    const [holder] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, other.id));
    await getDb(ctx.db)
      .update(email)
      .set({ orderMailId: null })
      .where(eq(email.id, f.mail.id));
    await getDb(ctx.db)
      .update(email)
      .set({ orderMailId: f.original.id })
      .where(eq(email.id, holder!.id));
    for (const keys of [[holder!.id], [f.mail.id, holder!.id]]) {
      await reconcileNow(
        ctx.db,
        keys.map((key) => ({ kind: "emailState", key })),
      );
      const [row] = await getDb(ctx.db)
        .select()
        .from(emailReadSnapshot)
        .where(eq(emailReadSnapshot.entityId, holder!.id));
      expect(
        emailRelationshipResult.parse(row?.relationshipFacts).purchaseLinks,
      ).toMatchObject([
        {
          purchaseId: f.purchase.shortcode,
          state: "dismissed",
          changedSinceReview: true,
        },
      ]);
    }
  });
  it("dirties only the Email whose own inputs changed", async () => {
    const f = await fixture();
    const other = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.party.id,
      vendorId: f.vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-second-message",
      threadId: "synthetic-second-thread",
      sender: "orders@example.test",
      subject: "Synthetic second order",
      receivedAt: new Date("2026-10-02T12:00:00Z"),
      rawChecksum: "d".repeat(64),
      content: { bodyText: "Synthetic second", bodyHtml: null, snippet: null },
    });
    const [second] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, other.id));
    if (!second) throw new Error("Missing second synthetic Email");
    const keys: string[] = [f.mail.id, second.id];
    const dirty = async () =>
      (
        await getDb(ctx.db)
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKind, "emailState"))
      )
        .map((row) => row.key)
        .filter((key) => keys.includes(key));
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "emailState", key })),
    );
    expect(await dirty()).toEqual([]);
    await append(ctx.db, [
      evidenceRow(emailPredictionEvidence, {
        emailId: second.id,
        checksum: second.checksum,
        classification: "unrelated",
        stage: "rule",
        reason: "Synthetic newsletter",
        classificationVersion: "synthetic-v2",
        application: "applied",
      }),
    ]);
    expect(await dirty()).toEqual([second.id]);
    await reconcileNow(ctx.db, [{ kind: "emailState", key: second.id }]);
    const [published] = await getDb(ctx.db)
      .select({ classification: email.classification })
      .from(email)
      .where(eq(email.id, second.id));
    expect(published?.classification).toBe("unrelated");
    expect(await dirty()).toEqual([]);

    // Another Email's link decision on this Email's order event changes the
    // suggestions this Email respects.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject("email", second.id),
        field: `link:${f.purchase.id}:${f.event.id}`,
        value: {
          decision: "dismissed",
          eventId: f.event.id,
          originalId: f.original.id,
          evidenceChecksum: f.checksum,
        },
      },
    ]);
    expect((await dirty()).sort()).toEqual([f.mail.id, second.id].sort());
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "emailState", key })),
    );
    // An independent event uses its own link slot.
    const [replacement] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: other.id,
        event: "placed",
        orderId: "SYNTHETIC-ORDER",
        sourceKey: "synthetic-replacement-event",
      })
      .returning();
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject("email", second.id),
        field: `link:${f.purchase.id}:${replacement!.id}`,
        value: {
          decision: "dismissed",
          eventId: replacement!.id,
          originalId: other.id,
          evidenceChecksum: second.checksum,
        },
      },
    ]);
    expect((await dirty()).sort()).toEqual([f.mail.id, second.id].sort());
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "emailState", key })),
    );
    // A Run assignment changes the Run an import outcome reads.
    await emitEmailRunAssignment(ctx.db, [f.mail.id]);
    expect(await dirty()).toEqual([f.mail.id]);
    await reconcileNow(ctx.db, [{ kind: "emailState", key: f.mail.id }]);
    // Unlinking the owner's login changes who owns the Email.
    await setMemberLoginParty(ctx.db, ctx.actor.userId, null, ctx.actor);
    expect((await dirty()).sort()).toEqual([f.mail.id, second.id].sort());
  });
  it("replays the same link publication without another decision", async () => {
    const f = await fixture();
    const input = {
      eventId: f.event.id,
      purchaseId: f.purchase.id,
      decision: "linked" as const,
      evidenceChecksum: f.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member" as const,
    };
    const first = await publishEmailLinkDecision(ctx.db, input);
    const before = await getDb(ctx.db).select().from(decision);
    expect(
      (
        await publishEmailLinkDecision(ctx.db, {
          ...input,
          eventId: input.eventId.toUpperCase(),
        })
      ).id,
    ).toBe(first.id);
    expect(await getDb(ctx.db).select().from(decision)).toEqual(before);
    expect(
      await getDb(ctx.db).select().from(emailLinkDecisionsRead),
    ).toHaveLength(1);
    const second = await insert(ctx.db, "purchase", {
      vendorId: f.vendor.id,
      orderId: "SYNTHETIC-SECOND",
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: f.original.id,
        event: "placed",
        orderId: "SYNTHETIC-SECOND",
        sourceKey: "synthetic-second-event",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      ...input,
      eventId: event!.id,
      purchaseId: second.id,
    });
    const links = await getDb(ctx.db).select().from(emailLinkDecisionsRead);
    expect(
      links
        .filter((row) => row.active)
        .map((row) => row.purchaseId)
        .sort(),
    ).toEqual([f.purchase.id, second.id].sort());
    // The Decision writer stores uuid subjects and link fields canonically.
    const [ref] = await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `email:${f.mail.id.toUpperCase()}`,
        field: `link:${second.id.toUpperCase()}:${event!.id.toUpperCase()}`,
        value: {
          ...input,
          eventId: event!.id,
          purchaseId: second.id,
          originalId: f.original.id,
        },
      },
    ]);
    expect(
      await getDb(ctx.db)
        .select({ subject: decision.subject, field: decision.field })
        .from(decision)
        .where(eq(decision.id, ref!.id)),
    ).toEqual([
      {
        subject: `email:${f.mail.id}`,
        field: `link:${second.id}:${event!.id}`,
      },
    ]);
    await getDb(ctx.db)
      .update(email)
      .set({ deletedAt: new Date() })
      .where(eq(email.id, f.mail.id));
    const detached = await getDb(ctx.db).select().from(emailLinkDecisionsRead);
    expect(detached).toHaveLength(2);
    expect(detached.every((row) => !row.active && row.emailId === null)).toBe(
      true,
    );
  });
  it("refuses a stale checksum and another member before recording intent", async () => {
    const f = await fixture();
    const before = await getDb(ctx.db).select().from(decision);
    await expect(
      decideEmailPurchase(
        ctx.db,
        { ...(await command(f, "linked")), expectedChecksum: "f".repeat(64) },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed/);
    await expect(
      decideEmailPurchase(
        ctx.db,
        await command(f, "linked"),
        buildActorContext(userId.parse("synthetic-other-member")),
      ),
    ).rejects.toThrow(/owner/);
    expect(await getDb(ctx.db).select().from(decision)).toEqual(before);
  });
});
