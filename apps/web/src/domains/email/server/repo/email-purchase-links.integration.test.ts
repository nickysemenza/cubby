import { buildActorContext } from "@cubby/schemas/context";
import { emailPurchaseFact } from "@cubby/schemas/email-relationship-facts";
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
  emailInScopeFilterSql,
  emailInScopeSql,
  foldScopedEmailPurchaseFacts,
  emailLinkStateSql,
  orderNumberTouchesMail,
  readExactOrderLinkCandidates,
  readEmailPurchaseEvidence,
  readEmailPurchaseLinks,
  cachedEmailLinkedSql,
  type EmailPurchaseScope,
} from "~/domains/email/server/repo/email-purchase-links";
import { syntheticEmailPurchaseLinkFixture } from "~/domains/email/server/repo/email-purchase-links.fixtures";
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
import { associateShipment } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { needsYouQuestion } from "~/server/db/schema";
import {
  email,
  emailPurchaseLink,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipment,
  shipmentObservation,
  sourceOrderObservation,
  purchase as purchaseTable,
  vendor as vendorTable,
  orderMailEvent,
  financialTransactionAllocation,
  expense,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

describe("Email Purchase link decisions", () => {
  const ctx = withTestDb();
  const fixture = () => syntheticEmailPurchaseLinkFixture(ctx);
  const publishAgentLink = (
    f: Awaited<ReturnType<typeof fixture>>,
    overrides?: Partial<
      Pick<
        Parameters<typeof publishEmailLinkDecision>[1],
        "eventId" | "purchaseId"
      >
    >,
  ) =>
    publishEmailLinkDecision(
      ctx.db,
      {
        eventId: f.event.id,
        purchaseId: f.purchase.id,
        decision: "linked",
        evidenceChecksum: f.checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
        ...overrides,
      },
      "automatic",
    );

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
  /** One delivery notice of this Email, kept as a parcel's evidence. */
  async function recordParcel(
    holder: typeof email.$inferSelect,
    shipmentId: typeof shipment.$inferSelect.id,
    trackingNumber: string | null = null,
  ) {
    const sourceKey = `email:${holder.id}`;
    const q = getDb(ctx.db);
    const [capture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey,
        checksum: holder.checksum,
        emailId: holder.id,
        actorUserId: ctx.actor.userId,
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", holder.shortcode),
          checksum: holder.checksum,
        },
      })
      .returning();
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({
        sourceKey,
        packageKey: "pkg-1",
        shipmentId: shipmentId,
      })
      .returning();
    await q.insert(shipmentObservation).values({
      shipmentId: shipmentId,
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
        trackingNumber,
      },
      firstSeenAt: new Date("2026-06-10T10:00:00Z"),
      lastSeenAt: new Date("2026-06-10T10:00:00Z"),
    });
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
      const [prior] = (await facts(mail.id)).purchaseLinks;
      await retractAutomaticEmailLinks(ctx.db, {
        emailId: mail.id,
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
      });
      for (const staleChoice of ["linked", "dismissed"] as const) {
        await expect(
          decideEmailPurchase(
            ctx.db,
            await command(
              f,
              staleChoice,
              purchase.shortcode,
              prior!.choiceBasis!,
            ),
            ctx.actor,
          ),
        ).rejects.toThrow("no longer current");
      }
      if (choice !== "unanswered") {
        await decideEmailPurchase(
          ctx.db,
          await command(
            f,
            choice,
            f.purchase.shortcode,
            (await facts(mail.id)).purchaseLinks[0]!.choiceBasis!,
          ),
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
      await recordParcel(holder, matched.id, orderNumber);
      expect(
        await resolveShipmentPurchaseFromSources(ctx.db, matched.id),
      ).toBeNull();
      const [fresh] = await q
        .insert(orderMailEvent)
        .values({
          orderMailId: event.orderMailId,
          event: "shipped",
          orderId: `#${event.orderId!.toLowerCase()}`,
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
          acceptedAt: emailPurchaseLink.acceptedAt,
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
      {
        purchaseId: purchase.id,
        sourceOrderId: observation.id,
        changed: true,
        acceptedAt: observation.createdAt,
      },
    ];
    expect(await accepted()).toEqual(expected);
    await q
      .update(emailPurchaseLink)
      .set({ acceptedAt: null })
      .where(
        and(
          eq(emailPurchaseLink.emailId, mail.id),
          eq(emailPurchaseLink.kind, "accepted"),
        ),
      );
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
  });
  async function facts(id: typeof email.$inferSelect.id) {
    await reconcileEmail(ctx.db, id);
    const [row] = await getDb(ctx.db)
      .select({
        id: email.id,
        linkState: email.linkState,
        funnelLinked: email.funnelLinked,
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
    choice: "linked" | "dismissed" | "distinct",
    targetShortcode = f.purchase.shortcode,
    observedBasis?: string,
  ) => ({
    id: parseShortcodeFor("email", f.mail.shortcode),
    purchaseId: parseShortcodeFor("purchase", targetShortcode),
    choiceBasis:
      observedBasis ??
      emailPurchaseChoiceBasis({
        emailId: f.mail.id,
        purchaseId: await resolveOrThrow(ctx.db, "purchase", targetShortcode),
        eventId: f.event.id,
        decisionId: null,
      }),
    expectedChecksum: f.checksum,
    decision: choice,
  });

  it("finds an exact link when the printed order number differs only in formatting", async () => {
    const f = await fixture();
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: "#synthetic-order" })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(
      await readEmailPurchaseEvidence(
        ctx.db,
        [f.mail.id],
        null,
        "respect",
        "live",
      ),
    ).toContainEqual(
      expect.objectContaining({ purchaseId: f.purchase.id, kind: "suggested" }),
    );
  });

  it("requires a fresh choice when a dismissed link gains a competing Purchase", async () => {
    const f = await fixture();
    await decideEmailPurchase(ctx.db, await command(f, "dismissed"), ctx.actor);
    const [oldLink] = (await facts(f.mail.id)).purchaseLinks;
    const next = await insert(ctx.db, "purchase", { vendorId: f.vendor.id });
    await publishEmailLinkDecision(ctx.db, {
      eventId: f.event.id,
      purchaseId: next.id,
      decision: "linked",
      evidenceChecksum: f.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });
    const replacement = await command(
      f,
      "linked",
      f.purchase.shortcode,
      oldLink!.choiceBasis!,
    );
    await expect(
      decideEmailPurchase(ctx.db, replacement, ctx.actor),
    ).rejects.toThrow("no longer current");
    const fresh = (await facts(f.mail.id)).purchaseLinks.find(
      (link) => link.purchaseId === replacement.purchaseId,
    );
    expect(fresh?.replacesPurchaseIds).toEqual([next.shortcode]);
    await decideEmailPurchase(
      ctx.db,
      { ...replacement, choiceBasis: fresh!.choiceBasis! },
      ctx.actor,
    );
    expect((await facts(f.mail.id)).purchaseLinks[0]).toMatchObject({
      purchaseId: replacement.purchaseId,
      state: "linked",
    });
  });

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
    expect((await facts(f.mail.id)).facts).toContainEqual(
      expect.objectContaining({
        decisionId: "12345678-1234-f234-1234-123456789abc",
      }),
    );
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ supersededAt: new Date() })
      .where(eq(orderMailEvent.id, f.event.id));
    const [newEvent] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: f.original.id,
        event: "shipped",
        orderId: "SYNTHETIC-OTHER",
        sourceKey: "synthetic-new-event",
      })
      .returning();
    if (!newEvent) throw new Error("Missing replacement order event");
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
      await command(
        f,
        "linked",
        replacement.shortcode,
        emailPurchaseChoiceBasis({
          emailId: f.mail.id,
          purchaseId: replacement.id,
          eventId: newEvent.id,
        }),
      ),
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
    await publishAgentLink(f);
    const link = { purchaseId: f.purchase.shortcode, state: "linked" };
    const agentFacts = await facts(f.mail.id);
    expect(agentFacts).toMatchObject({
      purchaseLinks: [{ ...link, proposedBy: "agent" }],
    });
    const [agentLink] = agentFacts.purchaseLinks;
    await decideEmailPurchase(
      ctx.db,
      await command(f, "linked", f.purchase.shortcode, agentLink!.choiceBasis!),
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
    const survivorCommand = await command(
      f,
      "linked",
      survivor.shortcode,
      dismissedLink!.choiceBasis!,
    );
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
  /** An Email about PRINTED whose agent link and parcel are on WRONG. */
  async function wrongParcel() {
    const f = await fixture();
    const right = await insert(ctx.db, "purchase", {
      vendorId: f.vendor.id,
      orderId: "SYNTHETIC-PRINTED",
      purchaserOverrideId: f.party.id,
    });
    const parcel = await insert(ctx.db, "shipment", {
      name: "Synthetic misplaced parcel",
      purpose: "incoming",
      purchaseId: f.purchase.id,
      orderId: f.purchase.orderId,
    });
    await recordParcel(f.mail, parcel.id);
    await publishAgentLink(f);
    const decide = async (
      target: { shortcode: string },
      choice: "linked" | "dismissed" | "distinct",
    ) => {
      const link = (await facts(f.mail.id)).purchaseLinks.find(
        ({ purchaseId }) => purchaseId === target.shortcode,
      );
      await decideEmailPurchase(
        ctx.db,
        await command(
          f,
          choice,
          parseShortcodeFor("purchase", target.shortcode),
          link!.choiceBasis!,
        ),
        ctx.actor,
      );
    };
    const states = async () =>
      (await facts(f.mail.id)).purchaseLinks.map(({ purchaseId, state }) => [
        purchaseId,
        state,
      ]);
    const move = (target: { shortcode: string }) =>
      associateShipment(
        ctx.db,
        { shipmentId: parcel.shortcode, purchaseId: target.shortcode },
        ctx.actor,
      );
    return { f, right, wrong: f.purchase, decide, states, move };
  }
  // Failure mode: the next reconcile linked the Email again through its parcel,
  // and that link had no event a second dismissal could name.
  it.each(["dismissed", "distinct"] as const)(
    "keeps a member's %s choice when the Email's parcel is on that Purchase",
    async (choice) => {
      const { f, wrong, decide, states } = await wrongParcel();
      await decide(wrong, choice);
      expect(await states()).toEqual([[wrong.shortcode, choice]]);
      expect(await facts(f.mail.id)).toMatchObject({ linked: false });
      await decide(wrong, "linked");
      expect(await states()).toEqual([[wrong.shortcode, "linked"]]);
    },
  );
  it.each([
    ["the order's number", ["SYNTHETIC-ORDER"], "Synthetic store", true],
    ["a part of the order", ["SYNTHETIC-ORDER-2"], "Synthetic store", true],
    ["no order number", [], "Synthetic store", true],
    [
      "both orders' numbers",
      ["SYNTHETIC-OTHER", "SYNTHETIC-ORDER"],
      "Synthetic store",
      true,
    ],
    ["another number from a carrier", ["SYNTHETIC-OTHER"], "UPS", true],
    ["only another order", ["SYNTHETIC-OTHER"], "Synthetic store", false],
    ["only an invoice number", ["INV-20931"], "Synthetic store", true],
  ])(
    "reads a parcel's link for a mail that prints %s",
    async (_case, orderKeys, name, links) => {
      const f = await fixture();
      const q = getDb(ctx.db);
      await q
        .update(vendorTable)
        .set({ name })
        .where(eq(vendorTable.id, f.vendor.id));
      await q
        .update(email)
        .set({ orderKeys, mailKeysChecksum: f.checksum })
        .where(eq(email.id, f.mail.id));
      if (_case === "only another order")
        await q
          .update(orderMailEvent)
          .set({ orderId: null })
          .where(eq(orderMailEvent.id, f.event.id));
      const parcel = await insert(ctx.db, "shipment", {
        name: "Synthetic shared parcel",
        purpose: "incoming",
        purchaseId: f.purchase.id,
      });
      await recordParcel(f.mail, parcel.id);
      expect(await facts(f.mail.id)).toMatchObject({ linked: links });

      // The member's own link holds whatever the mail prints.
      await decideEmailPurchase(ctx.db, await command(f, "linked"), ctx.actor);
      expect(await facts(f.mail.id)).toMatchObject({ linked: true });
    },
  );
  // The two corrections a member can make, in either order, and their undo.
  it("corrects the parcel, then the Email's link", async () => {
    const { right, wrong, decide, states, move } = await wrongParcel();
    await move(right);
    await decide(wrong, "dismissed");
    expect(await states()).toEqual([
      [right.shortcode, "linked"],
      [wrong.shortcode, "dismissed"],
    ]);
    await move(wrong);
    expect(await states()).toEqual([[wrong.shortcode, "dismissed"]]);
  });
  it("corrects the Email's link, then the parcel", async () => {
    const { f, right, wrong, decide, states, move } = await wrongParcel();
    await decide(wrong, "dismissed");
    const [printed] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: f.original.id,
        event: "delivered",
        orderId: right.orderId,
        sourceKey: "synthetic-printed-event",
      })
      .returning();
    await publishAgentLink(f, { eventId: printed!.id, purchaseId: right.id });
    await move(right);
    await decide(right, "linked");
    expect(await states()).toEqual([
      [right.shortcode, "linked"],
      [wrong.shortcode, "dismissed"],
    ]);
  });
  it("offers a choice a member can make when a parcel's link is read first", () => {
    const ids = [1, 2, 3, 4, 5].map(
      (n) => `0000000${n}-0000-4000-8000-000000000000`,
    );
    const [emailId, purchaseId, vendorId, eventId, decisionId] = ids;
    const link = {
      purchaseId: purchaseId!,
      purchaseShortcode: "PUR-23456",
      vendorId: vendorId!,
      kind: "linked" as const,
      changed: false,
    };
    const [shown] = foldScopedEmailPurchaseFacts({
      facts: [
        { ...link, eventId: null, decisionId: null, proposedBy: "import" },
        {
          ...link,
          eventId: eventId!,
          decisionId: decisionId!,
          proposedBy: "agent",
        },
      ].map((fact) => emailPurchaseFact.parse(fact)),
      emailId: emailId!,
      ownerId: "synthetic-owner",
      purchases: new Map([
        [purchaseId!, { id: purchaseId!, vendorId: vendorId!, ownerId: null }],
      ]),
    });
    expect(shown?.proposedBy).toBe("agent");
    expect(shown?.choiceBasis).toBe(
      emailPurchaseChoiceBasis({
        emailId: emailId!,
        purchaseId: purchaseId!,
        eventId: eventId!,
        decisionId: decisionId!,
      }),
    );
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
      const linkMap = await readEmailPurchaseLinks(ctx.db, keys);
      expect([...linkMap.keys()]).toEqual([holder.id]);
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
  it("enforces identical owner visibility across correlated linked, state, and scope filter SQL", async () => {
    const ownerA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Owner A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const ownerB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Owner B",
      kind: "member",
    });
    const ownerC = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Owner C",
      kind: "member",
    });
    const shop = await insert(ctx.db, "vendor", {
      name: "Synthetic Visibility Shop",
    });
    const accountA = await insert(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: ownerA.id,
    });
    const accountB = await insert(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: ownerB.id,
    });
    const deletedAccountB = await insert(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: ownerC.id,
      deletedAt: new Date(),
    });

    const ownPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: accountA.id,
      orderId: "SYN-VIS-OWN",
    });
    const otherAccountPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: accountB.id,
      orderId: "SYN-VIS-OTHER",
    });
    const overrideToAPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: accountB.id,
      purchaserOverrideId: ownerA.id,
      orderId: "SYN-VIS-OVERRIDE-A",
    });
    const overrideToBPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: accountA.id,
      purchaserOverrideId: ownerB.id,
      orderId: "SYN-VIS-OVERRIDE-B",
    });
    const deletedAccountPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: deletedAccountB.id,
      orderId: "SYN-VIS-DEL-ACCT",
    });
    const deletedPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: accountA.id,
      orderId: "SYN-VIS-DEL-PUR",
      deletedAt: new Date(),
    });
    const unownedPurchase = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      orderId: "SYN-VIS-UNOWNED",
    });

    const makeMail = async (
      partyId: typeof ownerA.id,
      tag: string,
      opts?: { vendorId?: typeof shop.id; uncomputed?: boolean },
    ) => {
      const retained = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: partyId,
        vendorId: opts?.vendorId ?? null,
        mailboxId: `vis-${tag}`,
        messageId: `msg-${tag}`,
        sender: "orders@vis.example",
        subject: `Visibility ${tag}`,
        rawChecksum: tag.padEnd(64, "a"),
      });
      await getDb(ctx.db)
        .update(email)
        .set({
          projectionComputedAt: opts?.uncomputed ? null : new Date(),
        })
        .where(eq(email.id, retained.emailId));
      return retained.emailId;
    };

    const mailOwn = await makeMail(ownerA.id, "own");
    const mailWrongOwner = await makeMail(ownerA.id, "wrong-owner");
    const mailOverrideAllow = await makeMail(ownerA.id, "override-allow");
    const mailOverrideDeny = await makeMail(ownerA.id, "override-deny");
    const mailDeletedAccount = await makeMail(ownerA.id, "deleted-acct");
    const mailDeletedPurchase = await makeMail(ownerA.id, "deleted-pur");
    const mailUnownedB = await makeMail(ownerB.id, "unowned-b");
    const mailSenderProofA = await makeMail(ownerA.id, "sender-proof-a", {
      vendorId: shop.id,
    });
    const mailSenderProofB = await makeMail(ownerB.id, "sender-proof-b", {
      vendorId: shop.id,
    });
    const mailUncomputed = await makeMail(ownerA.id, "uncomputed", {
      uncomputed: true,
    });

    const link = async (
      emailId: typeof mailOwn,
      purchaseId: typeof ownPurchase.id,
      kind: "linked" | "suggested",
    ) => {
      await getDb(ctx.db).insert(emailPurchaseLink).values({
        emailId,
        purchaseId,
        kind,
        source: "member",
        changed: false,
        ownerEligible: true,
      });
    };

    await link(mailOwn, ownPurchase.id, "linked");
    await link(mailWrongOwner, otherAccountPurchase.id, "linked");
    await link(mailOverrideAllow, overrideToAPurchase.id, "linked");
    await link(mailOverrideDeny, overrideToBPurchase.id, "linked");
    await link(mailDeletedAccount, deletedAccountPurchase.id, "suggested");
    await link(mailDeletedPurchase, deletedPurchase.id, "linked");
    await link(mailUnownedB, unownedPurchase.id, "linked");

    const allMailIds = [
      mailOwn,
      mailWrongOwner,
      mailOverrideAllow,
      mailOverrideDeny,
      mailDeletedAccount,
      mailDeletedPurchase,
      mailUnownedB,
      mailSenderProofA,
      mailSenderProofB,
      mailUncomputed,
    ];

    // 1. Unscoped linked flag (opening one Email by shortcode) must honor live
    // ownership, purchaserOverrideId, deleted VendorAccount, deleted Purchase,
    // and uncomputed projection nulls.
    const linkedRows = await getDb(ctx.db)
      .select({
        id: email.id,
        linked: cachedEmailLinkedSql(),
        state: emailLinkStateSql(null),
      })
      .from(email)
      .where(isNull(email.deletedAt));
    const linkedById = new Map(linkedRows.map((row) => [row.id, row]));
    const expectedStates = [
      [mailOwn, true, "linked"],
      [mailWrongOwner, false, "none"],
      [mailOverrideAllow, true, "linked"],
      [mailOverrideDeny, false, "none"],
      [mailDeletedAccount, false, "suggested"],
      [mailDeletedPurchase, false, "none"],
      [mailUnownedB, true, "linked"],
      [mailUncomputed, null, null],
    ] as const;
    for (const [id, linked, state] of expectedStates) {
      expect(linkedById.get(id)).toEqual({ id, linked, state });
    }

    // 2. emailInScopeFilterSql must match the exact same Email IDs as
    // emailInScopeSql for every scope kind (purchase, vendor, vendorAccount,
    // purchases with and without excludeEmailId).
    const scopes: EmailPurchaseScope[] = [
      { kind: "purchase", purchaseId: ownPurchase.id },
      { kind: "purchase", purchaseId: otherAccountPurchase.id },
      { kind: "purchase", purchaseId: overrideToAPurchase.id },
      { kind: "purchase", purchaseId: overrideToBPurchase.id },
      { kind: "purchase", purchaseId: deletedAccountPurchase.id },
      { kind: "purchase", purchaseId: deletedPurchase.id },
      { kind: "purchase", purchaseId: unownedPurchase.id },
      { kind: "vendor", vendorId: shop.id },
      { kind: "vendorAccount", vendorId: shop.id, ownerId: ownerA.id },
      { kind: "vendorAccount", vendorId: shop.id, ownerId: ownerB.id },
      {
        kind: "purchases",
        purchaseIds: [
          ownPurchase.id,
          otherAccountPurchase.id,
          overrideToAPurchase.id,
          unownedPurchase.id,
        ],
        excludeEmailId: null,
      },
      {
        kind: "purchases",
        purchaseIds: [
          ownPurchase.id,
          overrideToAPurchase.id,
          unownedPurchase.id,
        ],
        excludeEmailId: mailOwn,
      },
    ];

    for (const scope of scopes) {
      const [fromOldShape, fromFilter] = await Promise.all([
        getDb(ctx.db)
          .select({ id: email.id })
          .from(email)
          .where(and(isNull(email.deletedAt), emailInScopeSql(scope))),
        getDb(ctx.db)
          .select({ id: email.id })
          .from(email)
          .where(and(isNull(email.deletedAt), emailInScopeFilterSql(scope))),
      ]);
      const oldIds = fromOldShape
        .map((r) => r.id)
        .filter((id) => allMailIds.includes(id))
        .sort();
      const newIds = fromFilter
        .map((r) => r.id)
        .filter((id) => allMailIds.includes(id))
        .sort();
      expect(newIds, `scope mismatch for ${JSON.stringify(scope)}`).toEqual(
        oldIds,
      );
    }

    // Spot-check key boundary outcomes on vendorAccount scope.
    const accountAMails = (
      await getDb(ctx.db)
        .select({ id: email.id })
        .from(email)
        .where(
          and(
            isNull(email.deletedAt),
            emailInScopeFilterSql({
              kind: "vendorAccount",
              vendorId: shop.id,
              ownerId: ownerA.id,
            }),
          ),
        )
    )
      .map((r) => r.id)
      .sort();
    expect(accountAMails).toEqual(
      [mailOwn, mailOverrideAllow, mailDeletedAccount, mailSenderProofA].sort(),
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

  it("excludes superseded automatic links and inactive link decisions during reconcileEmail", async () => {
    const f = await fixture();
    await publishAgentLink(f);

    const linksOf = () =>
      getDb(ctx.db)
        .select({
          purchaseId: emailPurchaseLink.purchaseId,
          kind: emailPurchaseLink.kind,
        })
        .from(emailPurchaseLink)
        .where(eq(emailPurchaseLink.emailId, f.mail.id));
    const mailState = async () =>
      (
        await getDb(ctx.db)
          .select({
            funnelLinked: email.funnelLinked,
            linkState: email.linkState,
          })
          .from(email)
          .where(eq(email.id, f.mail.id))
      )[0];

    expect(await linksOf()).toEqual([
      { purchaseId: f.purchase.id, kind: "linked" },
    ]);
    expect(await mailState()).toEqual({
      funnelLinked: true,
      linkState: "linked",
    });

    // Superseding the automatic link's event must drop it from projection on reconcile.
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ supersededAt: new Date() })
      .where(eq(orderMailEvent.id, f.event.id));
    await reconcileEmail(ctx.db, f.mail.id);

    expect(await linksOf()).toEqual([]);
    expect(await mailState()).toEqual({
      funnelLinked: false,
      linkState: "none",
    });

    // An explicit active: false link decision must not project as linked.
    const slot = `link:${f.purchase.id}:${f.event.id}`;
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: `email:${f.mail.id}`,
        slot,
        field: slot,
        value: {
          decision: "linked",
          eventId: f.event.id,
          purchaseId: f.purchase.id,
          originalId: f.original.id,
          evidenceChecksum: f.checksum,
          proposedBy: "member",
          authority: "member",
          active: false,
        },
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await reconcileEmail(ctx.db, f.mail.id);

    expect(await linksOf()).toEqual([]);
    expect(await mailState()).toEqual({
      funnelLinked: false,
      linkState: "none",
    });
  });
});
