import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { emailLinkDecisionsRead } from "~/domains/email/server/repo/email-decision-sql";
import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import {
  emailPurchaseChoiceBasis,
  emailInScopeSql,
  emailLinkStateSql,
  orderNumberTouchesMail,
  readExactOrderLinkCandidates,
  readEmailPurchaseEvidence,
  readEmailPurchaseLinks,
  cachedEmailLinkedSql,
} from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import { emailOperatorReport } from "~/domains/email/server/repo/report-email-operator";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { resolveShipmentPurchaseFromSources } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import {
  mergePurchases,
  deletePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { createStandingRule } from "~/domains/standing-rules/server/repo/standing-rules";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { needsYouQuestion } from "~/server/db/schema";
import {
  email,
  emailPurchaseLink,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservation,
  sourceOrderObservation,
  purchase as purchaseTable,
  orderMailEvent,
  financialTransactionAllocation,
  expense,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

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
  async function replaceHolder(
    f: Awaited<ReturnType<typeof fixture>>,
    checksum: string,
  ) {
    const other = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.party.id,
      vendorId: f.vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-holder-message",
      threadId: "synthetic-holder-thread",
      sender: "orders@example.test",
      subject: "Synthetic order copy",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: checksum,
      content: { bodyText: "Synthetic copy", bodyHtml: null, snippet: null },
    });
    const [holder] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, other.id));
    if (!holder) throw new Error("Missing replacement holder");
    await getDb(ctx.db)
      .update(email)
      .set({ orderMailId: null })
      .where(eq(email.id, f.mail.id));
    await getDb(ctx.db)
      .update(email)
      .set({ orderMailId: f.original.id })
      .where(eq(email.id, holder.id));
    return holder;
  }
  it.each(["unanswered", "dismissed", "distinct"] as const)(
    "keeps a withdrawn event out of automatic matching after replacement (%s)",
    async (choice) => {
      const f = await fixture();
      const { mail, purchase, party, vendor, event, checksum } = f;
      const q = getDb(ctx.db);
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event.id,
          purchaseId: purchase.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
          emailId: mail.id,
        },
        "automatic",
      );
      await retractAutomaticEmailLinks(ctx.db, {
        emailId: mail.id,
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
      });
      if (choice !== "unanswered") {
        await decideEmailPurchase(
          ctx.db,
          { ...(await command(f, "dismissed")), decision: choice },
          ctx.actor,
        );
      }
      await q
        .update(purchaseTable)
        .set({ deletedAt: new Date() })
        .where(eq(purchaseTable.id, purchase.id));
      const replacement = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: event.orderId,
        purchaserOverrideId: party.id,
      });
      await q.insert(sourceOrderObservation).values({
        ledgerPartyId: party.id,
        purchaseId: replacement.id,
        vendorId: vendor.id,
        orderKey: "synthetic-reimport",
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic-export",
        checksum: "d".repeat(64),
        contentFingerprint: "b".repeat(64),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId: replacement.orderId,
            orderedAt: "2026-10-01",
            merchant: "Synthetic link merchant",
            currency: "USD",
            printedGrandTotal: 10,
            lines: [
              { title: "Synthetic item", amount: 10, lineKind: "principal" },
            ],
            payments: [],
          },
        },
      });
      expect(
        await readExactOrderLinkCandidates(ctx.db, {
          purchaseIds: [replacement.id],
        }),
      ).toEqual([]);
      expect(
        await readExactOrderLinkCandidates(
          ctx.db,
          { emailIds: [mail.id] },
          "same-event",
        ),
      ).toEqual([]);
      expect(
        await readEmailPurchaseEvidence(
          ctx.db,
          [mail.id],
          null,
          "respect",
          "live",
        ),
      ).toMatchObject([
        { kind: "suggested", eventId: event.id, purchaseId: replacement.id },
      ]);
      expect(
        await orderNumberTouchesMail(ctx.db, party.id, vendor.id, [
          event.orderId!,
        ]),
      ).toBe(false);
      const holder = await replaceHolder(f, checksum);
      expect(
        await readExactOrderLinkCandidates(ctx.db, { emailIds: [holder.id] }),
      ).toEqual([]);
      const orderNumber = "SYN-TRACK-423";
      const matched = await insert(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purpose: "incoming",
      });
      const sourceKey = `email:${holder.id}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum,
          emailId: holder.id,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", holder.shortcode),
            checksum,
          },
        })
        .returning();
      const [pkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: "pkg-1",
          shipmentId: matched.id,
        })
        .returning();
      await q.insert(shipmentObservation).values({
        shipmentId: matched.id,
        sourceCaptureId: capture!.id,
        sourceKey,
        sourcePackageId: pkg!.id,
        occurrenceKey: "occ-1",
        fingerprint: "fp-syn-parcel-1",
        event: {
          sourceEventKey: null,
          kind: "in_transit",
          time: { kind: "date", value: "2026-06-10" },
          timeBasis: "stated_event",
          rawStatus: "In transit",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: orderNumber,
        },
        firstSeenAt: new Date("2026-06-10T10:00:00Z"),
        lastSeenAt: new Date("2026-06-10T10:00:00Z"),
      });
      expect(
        await resolveShipmentPurchaseFromSources(ctx.db, matched.id),
      ).toBeNull();
      const [fresh] = await q
        .insert(orderMailEvent)
        .values({
          orderMailId: event.orderMailId,
          event: "shipped",
          orderId: event.orderId,
          sourceKey: "fresh-order-proof",
        })
        .returning();
      if (!fresh) throw new Error("Missing fresh evidence");
      expect(
        await orderNumberTouchesMail(ctx.db, party.id, vendor.id, [
          event.orderId!,
        ]),
      ).toBe(true);
      expect(
        await resolveShipmentPurchaseFromSources(ctx.db, matched.id),
      ).toMatchObject({ purchaseId: replacement.id });
      const candidates = await readExactOrderLinkCandidates(ctx.db, {
        purchaseIds: [replacement.id],
      });
      expect(candidates.map((row) => row.eventId)).toEqual([fresh.id]);
    },
  );

  it("rebuilds acceptance from the surviving reimport and retains checksum drift", async () => {
    const { mail, purchase, party, vendor } = await fixture();
    const q = getDb(ctx.db);
    const prior = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYNTHETIC-PRIOR",
    });
    const [observation] = await q
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: party.id,
        emailId: mail.id,
        purchaseId: prior.id,
        vendorId: vendor.id,
        orderKey: "synthetic-reimport",
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:synthetic-mailbox:synthetic-link-message",
        checksum: "d".repeat(64),
        contentFingerprint: "b".repeat(64),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId: prior.orderId,
            orderedAt: "2026-10-01",
            merchant: "Synthetic link merchant",
            currency: "USD",
            printedGrandTotal: 10,
            lines: [
              { title: "Synthetic item", amount: 10, lineKind: "principal" },
            ],
            payments: [],
          },
        },
      })
      .returning();
    if (!observation) throw new Error("Missing observation");
    await q
      .update(purchaseTable)
      .set({ deletedAt: new Date() })
      .where(eq(purchaseTable.id, prior.id));
    await q.insert(emailPurchaseLink).values({
      emailId: mail.id,
      purchaseId: purchase.id,
      kind: "accepted",
      source: "import",
    });
    await q
      .update(email)
      .set({
        status: "completed",
        classification: "related",
        projectionComputedAt: new Date(),
        latestOutcome: "imported",
        latestOutcomeDetail: {
          outcome: "imported",
          runId: null,
          category: null,
          executor: null,
          reason: null,
          waitingOn: null,
        },
      })
      .where(eq(email.id, mail.id));
    const warning = "no current accepted Purchase source";
    const report = async () =>
      JSON.stringify(
        await emailReviewReport(ctx.db, mail.shortcode, null, ctx.actor),
      );
    expect(await report()).toContain(warning);
    const operator = () =>
      emailOperatorReport(ctx.db, mail.shortcode, async () => null, ctx.actor);
    const stale = await operator();
    expect(stale.operator).toMatchObject({
      health: "warning",
      summary: expect.stringContaining("Missing Purchase source"),
    });
    expect(stale.blocks).toContainEqual(
      expect.objectContaining({
        key: "operator:pipeline",
        rows: expect.arrayContaining([
          expect.objectContaining({
            key: "stage:settled",
            state: { kind: "warning", label: "Missing Purchase source" },
          }),
        ]),
      }),
    );
    const accepted = async () => {
      await reconcileEmail(ctx.db, mail.id);
      return q
        .select({
          purchaseId: emailPurchaseLink.purchaseId,
          sourceOrderId: emailPurchaseLink.sourceOrderId,
          changed: emailPurchaseLink.changed,
        })
        .from(emailPurchaseLink)
        .where(
          and(
            eq(emailPurchaseLink.emailId, mail.id),
            eq(emailPurchaseLink.kind, "accepted"),
          ),
        );
    };
    expect(await accepted()).toEqual([]);
    await q.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: "purchaseEvent:synthetic-reimport",
      slot: `reimport-purchase:${prior.id}`,
      field: "reimport-purchase",
      value: {
        purchaseId: purchase.id,
        observationId: observation.id,
        priorPurchaseId: prior.id,
      },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const expected = [
      { purchaseId: purchase.id, sourceOrderId: observation.id, changed: true },
    ];
    expect(await accepted()).toEqual(expected);
    expect(await report()).not.toContain(warning);
    expect((await operator()).operator?.summary).toContain(
      "Settled · imported",
    );
    expect(await accepted()).toEqual(expected);
    expect(
      await readEmailPurchaseLinks(ctx.db, [mail.id], null).then((rows) =>
        rows.get(mail.id),
      ),
    ).toMatchObject([{ accepted: true }]);
  });
  it("preserves an independent receipt choice while resolving the email purchaser", async () => {
    const { mail, party } = await fixture();
    const key = "order:purchase:synthetic";
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: key,
      clusterKey: key,
      kind: "duplicate_or_conflict",
      primaryEntity: "email",
      primaryEntityId: mail.id,
      primaryShortcode: mail.shortcode,
      memberPartyId: party.id,
      prompt: "Which purchase?",
      metadata: { orderChoiceKey: key },
      actions: [
        {
          id: "distinct",
          label: "Neither",
          kind: "keep_distinct",
          payload: {},
        },
      ],
    });
    await reconcileEmail(ctx.db, mail.id);
    const [row] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, key));
    expect(row?.status).toBe("open");
  });
  it("asks who bought a named sender's order until a rule for its domain says it is noise", async () => {
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic household",
      kind: "household",
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic link merchant",
    });
    const checksum = "e".repeat(64);
    const { emailId } = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-named-message",
      sender: '"Synthetic Shop" <orders@news.shop.example>',
      subject: "Synthetic order",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: checksum,
      content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
    });
    const q = getDb(ctx.db);
    await q.insert(sourceOrderObservation).values({
      ledgerPartyId: party.id,
      emailId,
      vendorId: vendor.id,
      orderKey: "synthetic-named-order",
      sourceKind: "mail_message",
      sourceExternalKey: "gmail:synthetic-mailbox:synthetic-named-message",
      checksum,
      contentFingerprint: "b".repeat(64),
      productBindings: [],
      extraction: {
        status: "ready",
        candidate: {
          orderId: "SYNTHETIC-NAMED",
          orderedAt: "2026-10-01",
          merchant: "Synthetic link merchant",
          currency: "USD",
          printedGrandTotal: 480,
          lines: [
            { title: "Synthetic item", amount: 480, lineKind: "principal" },
          ],
          payments: [],
        },
      },
    });
    const question = async () => {
      await reconcileEmail(ctx.db, emailId, { askPurchaser: true });
      return q
        .select({
          prompt: needsYouQuestion.prompt,
          status: needsYouQuestion.status,
        })
        .from(needsYouQuestion);
    };
    // Members are offered as the answers.
    await insert(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    expect(await question()).toEqual([
      {
        prompt: "Which member bought this order from shop.example?",
        status: "open",
      },
    ]);
    await createStandingRule(
      ctx.db,
      {
        label: "Synthetic noise",
        match: { domain: "email", senderDomain: "shop.example" },
        outcome: { domain: "email", action: "ignore_noise" },
      },
      ctx.actor,
    );
    expect(await question()).toMatchObject([{ status: "dismissed" }]);
  });
  async function facts(id: typeof email.$inferSelect.id) {
    await reconcileEmail(ctx.db, id);
    const [row] = await getDb(ctx.db)
      .select({
        id: email.id,
        ledgerPartyId: email.ledgerPartyId,
        linkState: email.linkState,
        funnelLinked: email.funnelLinked,
        projectionComputedAt: email.projectionComputedAt,
      })
      .from(email)
      .where(eq(email.id, id));
    if (!row) throw new Error("Email missing");
    const [evidence, linkMap] = await Promise.all([
      readEmailPurchaseEvidence(ctx.db, [row.id], null),
      readEmailPurchaseLinks(ctx.db, [row.id], null),
    ]);
    return {
      linked: row.funnelLinked,
      linkState: row.linkState,
      facts: evidence,
      purchaseLinks: linkMap.get(row.id) ?? [],
    };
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
      .delete(emailPurchaseLink)
      .where(eq(emailPurchaseLink.emailId, f.mail.id));
    await getDb(ctx.db)
      .update(email)
      .set({
        projectionComputedAt: null,
        linkState: "none",
        funnelLinked: false,
        funnelAccepted: false,
      })
      .where(eq(email.id, f.mail.id));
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
    await reconcileEmail(ctx.db, f.mail.id);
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
    const holder = await replaceHolder(f, "d".repeat(64));
    for (const keys of [[holder.id], [f.mail.id, holder.id]]) {
      for (const key of keys) await reconcileEmail(ctx.db, key);
      const linkMap = await readEmailPurchaseLinks(ctx.db, [holder.id], null);
      expect(linkMap.get(holder.id)).toMatchObject([
        {
          purchaseId: f.purchase.shortcode,
          state: "dismissed",
          changedSinceReview: true,
        },
      ]);
    }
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
