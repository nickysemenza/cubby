import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  EXTRACT_ORDER_TOOL,
} from "@cubby/schemas/import-run-agent";
import { recoverMailTrackingInputSchema } from "@cubby/schemas/maintenance";
import {
  importExtractionOutcome,
  importWriterInput,
  preparePurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
/**
 * Failures: a lifecycle notice bypasses package extraction merely because
 * its Purchase is imported; a confident
 * unrelated classification is not disposed of exactly as `purchase_import.mail_resolve`
 * `unrelated` would; a refund notice is settled without the coordinator; the
 * claimed Email arrives without its compact read; a repeated claim duplicates
 * a rule outcome; a first-page order match hides a cancellation on a later
 * page and is incorrectly settled without the coordinator; the claim omits
 * the sender's proven Vendor or the recorded Purchases its printed order id
 * names, so the coordinator spends a model call looking each up; an exact
 * carrier notice reaches the coordinator, invents a Purchase link or settles
 * with its package held for review.
 */
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import { readEmailPurchaseLinks } from "~/domains/email/server/repo/email-purchase-links";
import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { loadEmailImportOutcomes } from "~/domains/email/server/repo/import-outcome";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import {
  cubbyToolResult,
  mailAttemptOutcome,
  mailWriterOutcome,
} from "~/domains/purchase-agent/server/service/cubby-mcp";
import { claimImportTool } from "~/domains/purchase-agent/server/service/mail-attempts";
import { readMailClaimContext } from "~/domains/purchase-import/server/repo/mail-claim-context";
import { storedMailOutcome } from "~/domains/purchase-money/server/repo/mail-outcome";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  senderProofVendor,
  senderWebsiteVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import {
  emailClassificationObservation,
  email as emailTable,
  decision,
  expense,
  orderMail,
  orderMailEvent,
  runOperation,
  shipment,
  shipmentObservation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { describeToolError } from "~/server/mcp/tools/tool-error";
import { activeEmailPurchaseDecision } from "~/server/testing/email-link.fixtures";

import { recordMailAttempt } from "../repo/mail-attempts";
import { startMailImport } from "../repo/mail-import-run";
import { requeueRecentUnsettled } from "../repo/mail-tracking-recovery";
import { MAIL_IMPORT_RULE_REVISION } from "../service/mail-import-rule";
import { preparePurchaseImport } from "./import-orders";
import { claimMailImportWork } from "./mail-import-claim";
import { readMail, resolveMail, settleMail } from "./mail-tool";
import {
  bookedChargeFixture,
  mailSource,
  memberImport,
  retainedMailFixture,
} from "./order-import.fixtures";

const mailboxId = "synthetic-rule-mailbox";
const sender = "Synthetic Rule Shop <ship@rule-shop.example.test>";
const shop = "https://rule-shop.example.test";

const recipient = vi.fn<DecisionPort>(async () => ({
  answers: {
    selection: {
      type: "choice",
      choice: "c0",
      confidence: 0.97,
      probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
    },
  },
}));

describe("Mail import claim", () => {
  const ctx = withTestDb();

  async function world() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic rule member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Rule Shop",
      orderEmailSenders: ["ship@rule-shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: party.id,
    });
    const order = async (orderId: string, date?: string) => {
      const created = await createRepoIdentity(ctx, "purchase", {
        vendorId: seller.shortcode,
        vendorAccountId: account.shortcode,
        orderId,
        ...(date && { date }),
      });
      const [row] = await getDb(ctx.db)
        .select()
        .from(purchase)
        .where(eq(purchase.id, created.entityId));
      if (!row) throw new Error("Synthetic Purchase fixture missing");
      return { ...row, shortcode: created.output.id };
    };
    const retain = async (
      messageId: string,
      subject: string,
      bodyText: string,
      from = sender,
      bodyHtml: string | null = null,
      receivedAt?: Date,
    ) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        ...(receivedAt ? { receivedAt } : {}),
        sender: from,
        subject,
        checksum: await sha256Hex(
          `${subject}\n${bodyText}${bodyHtml ? `\n${bodyHtml}` : ""}`,
        ),
        content: { snippet: null, bodyText, bodyHtml },
      });
    // An accepted import source: what makes a Purchase itemized for the rule.
    // With a mail, its sender's address gains an accepted receipt of that Vendor.
    const itemize = async (
      purchaseId: PurchaseId,
      orderKey: string,
      receipt?: { mail: RetainedMail; vendorId: VendorId },
    ) => {
      const imported = await insertWithShortcode(ctx.db, "run", {
        purpose: "file_import",
        status: "completed",
        trigger: "manual",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: party.name,
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
      });
      const observations = await appendOrderEvidence(ctx.db, [
        {
          orderKey,
          emailId: receipt?.mail.emailId,
          input: importWriterInput.parse({
            ledgerPartyId: party.id,
            vendorId: receipt?.vendorId ?? seller.id,
            vendorAccountId: receipt ? null : account.id,
            runId: imported.id,
            source: receipt
              ? mailSource(receipt.mail)
              : {
                  kind: "vendor_export",
                  externalKey: orderKey,
                  checksum: await sha256Hex(orderKey),
                },
            extraction: {
              status: "ready",
              candidate: {
                orderId: null,
                orderedAt: null,
                merchant: seller.name,
                currency: "USD",
                printedGrandTotal: null,
                lines: [],
                payments: [],
              },
            },
            primaryDocumentImageId: null,
            screenshotImageId: null,
          }),
        },
      ]);
      await appendDecisionFixtures(
        ctx.db,
        ctx.actor,
        observations.map((observation) => ({
          channel: "assignment",
          kind: "set",
          subject: orderEventKey(observation),
          field: "purchaseId",
          value: purchaseId,
        })),
      );
      await settleOrderEvidence(ctx.db, observations);
      // An accepted observation records the Purchase it settled; this
      // id-less, line-less export has nothing for the reconciler to book.
      await getDb(ctx.db)
        .update(sourceOrderObservation)
        .set({ purchaseId })
        .where(
          inArray(
            sourceOrderObservation.id,
            observations.map((row) => row.id),
          ),
        );
    };
    return { party, seller, order, retain, itemize };
  }

  it("returns sender context without ranking by a missing order key", async () => {
    const { party, retain } = await world();
    const notice = await retain("notice", "Dispatch", "On the way");
    await retain("sibling", "Earlier notice", "Sent");
    const context = await readMailClaimContext(ctx.db, {
      mailboxId: notice.mailboxId,
      emailId: notice.emailId,
      ledgerPartyId: party.id,
      receivedAt: notice.receivedAt,
      threadId: null,
      sender: notice.sender,
      orderKeys: [],
      trackingNumbers: [],
    });
    expect(context.siblings).toEqual([
      expect.objectContaining({
        subject: "Earlier notice",
        sharedOrderKey: false,
      }),
    ]);
  });

  it("states when a hosted receipt has no authorized seller before offering extraction", async () => {
    const { party, retain } = await world();
    const receipt = await retain(
      "platform",
      "Order confirmation SYN-481",
      "Synthetic Garden Shop. Order SYN-481. One plant $15.00. Total $15.00.",
      "Receipts <receipts@platform.example.test>",
    );
    const { owner } = await admit(party, [receipt]);
    const work = await claimMailImportWork(ctx.db, owner.id);
    expect(work).toMatchObject({
      kind: "email",
      known: { senderVendor: null, linkablePurchaseIds: [] },
      orderImportHold: expect.stringContaining("Vendor"),
    });
  });

  it.each([
    ["the marketplace's own site", "https://www.market.example/", true],
    ["a storefront page on it", "https://market.example/shop/lantern", false],
    ["a storefront host on it", "https://lantern.market.example/", false],
    ["another site", "https://lantern.example/", false],
  ])("marks a sender proven for %s", async (_case, website, ownSite) => {
    const { party, retain } = await world();
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Market",
      website,
      orderEmailSenders: ["orders@mail.market.example"],
    });
    const receipt = await retain(
      "marketplace",
      "Order confirmed",
      "Sold by Paper Lantern Stall. Order SYN-482. One lantern $8.00. Total $11.00.",
      "Synthetic Market <orders@mail.market.example>",
    );
    const { owner } = await admit(party, [receipt]);
    const work = await claimMailImportWork(ctx.db, owner.id);
    expect(work).toMatchObject({
      known: { senderVendor: { name: "Synthetic Market" } },
    });
    expect(JSON.stringify(work).includes('"ownSite":true')).toBe(ownSite);
  });

  /**
   * An address one store holds, whose accepted receipts also name its sister
   * store. Claims one new Email from it and returns what the Email proves.
   */
  async function contestedSender(
    receipts: { own: number; sister: number; both?: number },
    policy: "learned" | "confirmed" = "learned",
    address = "orders@lumora.example",
    website: string | null = null,
  ) {
    const { party, retain, itemize } = await world();
    const from = `Lumora <${address}>`;
    const own = await insertWithShortcode(ctx.db, "vendor", {
      name: "Lumora",
      aliases: ["Lumora Club"],
      website,
      orderEmailSenders: [address],
      orderEmailSenderPolicies: { [address]: policy },
    });
    const sister = await insertWithShortcode(ctx.db, "vendor", {
      name: "Lumora Pantry",
      aliases: ["Larder Direct"],
    });
    for (const [kind, stores] of [
      ["own", [own]],
      ["sister", [sister]],
      ["both", [own, sister]],
    ] as const)
      for (let index = 0; index < (receipts[kind] ?? 0); index++) {
        const mail = await retain(`${kind}-${index}`, "Receipt", kind, from);
        for (const store of stores) {
          const key = `${store.shortcode}-${kind}-${index}`;
          const bought = await createRepoIdentity(ctx, "purchase", {
            vendorId: store.shortcode,
            orderId: key,
          });
          await itemize(bought.entityId, key, { mail, vendorId: store.id });
        }
      }
    expect(await readSenderAttributions(ctx.db, [address])).toMatchObject([
      { state: "disputed" },
    ]);
    let sent = 0;
    const write = (subject: string, text: string, html?: string) =>
      retain(`new-${++sent}`, subject, text, from, html);
    const claim = async (subject: string, text: string, html?: string) => {
      const mail = await write(subject, text, html);
      const { owner } = await admit(party, [mail]);
      const work = z
        .object({
          known: z.object({
            senderVendor: z.object({ name: z.string() }).nullable(),
          }),
          orderImportHold: z.string().optional(),
        })
        .parse(await claimMailImportWork(ctx.db, owner.id));
      return {
        vendor: work.known.senderVendor?.name ?? null,
        held: work.orderImportHold !== undefined,
      };
    };
    return { address, claim, party, own, write };
  }
  const proven = { vendor: "Lumora", held: false };
  const unproven = { vendor: null, held: true };

  it.each([
    ["writes from its store's website", {}, true],
    ["writes from no website of its store", { website: null }, false],
    ["also has a receipt of a sister store", { sister: 1 }, false],
    ["writes from a mail service", { address: "lumora@gmail.com" }, false],
    ["is excluded by another store", { rival: "excludes" }, false],
    ["is on another store's website too", { rival: "shares" }, false],
  ] as const)(
    "judges a learned address without a receipt of its store that %s",
    async (_case, given, proves) => {
      const {
        address = "orders@lumora.example",
        website = `https://${address.split("@")[1]}`,
        sister = 0,
        rival,
      }: {
        address?: string;
        website?: string | null;
        sister?: number;
        rival?: "excludes" | "shares";
      } = given;
      const { claim } = await contestedSender(
        { own: 0, sister },
        "learned",
        address,
        website,
      );
      if (rival)
        await insertWithShortcode(ctx.db, "vendor", {
          name: "Lumora Outlet",
          ...(rival === "shares"
            ? { website }
            : { orderEmailSenderPolicies: { [address]: "excluded" as const } }),
        });
      expect(await claim("Your order", "Lamp $15.00")).toEqual(
        proves ? proven : unproven,
      );
    },
  );

  it("lets an Email name its sender's store when an address also wrote for a sister store", async () => {
    const { address, claim } = await contestedSender({ own: 9, sister: 1 });
    expect(await claim("Your Lumora order", "Lamp $15.00")).toEqual(proven);
    expect(await claim("Your order", "Thanks from LUMORA!")).toEqual(proven);
    // The address itself still proves nobody.
    expect(await senderProofVendor(ctx.db, address)).toBeNull();
    expect(await senderWebsiteVendors(ctx.db, address)).toEqual([]);
  });

  it("asks when a mail from a contested address has any trace of a sister store", async () => {
    const { claim } = await contestedSender({ own: 9, sister: 1 });
    const ours = "Your Lumora order";
    for (const [subject, text, html] of [
      ["Lumora Pantry", "Lumora Pantry Lumora Pantry order"],
      ["Lumora Pantry's order confirmation", "Lamp $15.00"],
      [ours, "Packed by LumoraPantry"],
      [ours, "Packed by L\u00famora-Pantry"],
      [ours, "Packed by Larder Direct's team"],
      [ours, "From Lumora Pantry<help@shop.example>"],
      [ours, "Write to help@lumora-pantry.example"],
      [ours, "https://shop.example/?store=Lumora%20Pantry"],
      [ours, "https://shop.example/?store=Lumora+Pantry"],
      ...["%2520", "%252520", "%2526%2520"].map(
        (space) =>
          [
            ours,
            `100% off https://t.example/?next=https%3A%2F%2Fshop.example%2FLumora${space}Pantry`,
          ] as const,
      ),
      ...[
        "<p>Sold by Lumora Pantry</p>",
        "<p>Sold by <b>Lumora</b>&nbsp;<i>Pantry</i></p>",
        '<img alt="Lumora Pantry">',
        '<img alt="L&aacute;rder Direct">',
        '<p title="Sold by L&#97;rder Direct">Lamp</p>',
        '<a href="https://t.example/?a=1&amp;next=Lumora&#37;2520Pantry">Track</a>',
        '<a href="https://larderdirect.example/">Track</a>',
        '<p style="display:none">Lumora Pantry</p>',
      ].map(
        (html) =>
          [ours, `Lamp $15.00\n${"Thank you. ".repeat(40)}`, html] as const,
      ),
    ] as const)
      expect([subject, text, html, await claim(subject, text, html)]).toEqual([
        subject,
        text,
        html,
        unproven,
      ]);
  });

  it("asks when a mail from a contested address only links to its store", async () => {
    const { claim } = await contestedSender({ own: 9, sister: 1 });
    for (const text of [
      "Lamp $15.00",
      "Welcome to LumoraClub",
      "Write to help@lumora.example or https://lumora.example",
      "See www.lumora.example/help",
      "See //lumora.example/invoice/123",
      "See lumora.example",
    ])
      expect([text, await claim("Your order", text)]).toEqual([text, unproven]);
  });

  it("counts an Email with orders at both stores once", async () => {
    const { claim } = await contestedSender({ own: 8, sister: 1, both: 1 });
    expect(await claim("Your Lumora order", "Lamp $15.00")).toEqual(proven);
  });

  it("books no notice by what its text alone proves", async () => {
    const { claim } = await contestedSender({ own: 9, sister: 1 });
    const before = await getDb(ctx.db).$count(purchase);
    expect(
      await claim(
        "Your Lumora order has shipped",
        "Order #SYN-7788 is on its way via UPS. Tracking number: 1Z999AA10123456784",
      ),
    ).toEqual(proven);
    expect(await getDb(ctx.db).$count(purchase)).toBe(before);
  });

  it.each([
    ["a member confirmed the address", { own: 9, sister: 1 }, true],
    ["the store has too few of its receipts", { own: 8, sister: 1 }, false],
    ["the store has none of its receipts", { own: 0, sister: 1 }, false],
  ] as const)(
    "judges a contested sender when %s",
    async (_case, receipts, proves) => {
      const { claim } = await contestedSender(receipts, "confirmed");
      expect(await claim("Your Lumora order", "Lamp $15.00")).toEqual(
        proves ? proven : unproven,
      );
    },
  );

  it.each([
    ["fills", "Your Lumora order", "updated"],
    ["never fills", "Your order", "ORDER_IDENTITY_CANDIDATE"],
  ])(
    "%s a booked charge from a contested sender for a mail titled %s",
    async (_, subject, outcome) => {
      const { party, own, write } = await contestedSender({
        own: 9,
        sister: 1,
      });
      const target = await bookedChargeFixture(ctx.db, ctx.actor, {
        party,
        vendor: own,
        amount: 40,
        date: "2026-09-24",
      });
      const mail = await write(
        subject,
        "Lamp $30.00\nShade $10.00\nOrder total $40.00",
      );
      const imported = memberImport(ctx.db, ctx.actor, {
        key: "contested",
        orders: [
          {
            stableOrderId: "contested",
            vendorId: own.shortcode,
            source: mailSource(mail),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-8001",
                orderedAt: "2026-09-24T18:00:00Z",
                merchant: "Lumora",
                currency: "USD",
                printedGrandTotal: 40,
                lines: [
                  { title: "Lamp", amount: 30, lineKind: "principal" },
                  { title: "Shade", amount: 10, lineKind: "principal" },
                ],
                payments: [],
              },
            },
          },
        ],
      }).then(
        ({ committed }) => committed.items[0],
        ({ reason }: { reason?: string }) => ({ outcome: reason }),
      );
      expect(await imported).toMatchObject({
        outcome,
        ...(outcome === "updated" && { purchaseId: target.shortcode }),
      });
    },
  );

  it("never judges a shared platform's address by what its Email names", async () => {
    const { claim } = await contestedSender(
      { own: 9, sister: 1 },
      "confirmed",
      "orders@squareup.com",
    );
    expect(await claim("Your Lumora order", "Lamp $15.00")).toEqual(unproven);
  });

  it("keeps extraction available for a hosted receipt in a seller-scoped Run", async () => {
    const { party, seller, retain } = await world();
    const receipt = await retain(
      "platform",
      "Order confirmation SYN-481",
      "Synthetic Garden Shop. Order SYN-481. One plant $15.00. Total $15.00.",
      "Receipts <receipts@platform.example.test>",
    );
    const { owner } = await admit(party, [receipt]);
    await getDb(ctx.db)
      .update(run)
      .set({ vendorId: seller.id })
      .where(eq(run.id, owner.id));
    const work = await claimMailImportWork(ctx.db, owner.id);
    expect(work).toMatchObject({
      kind: "email",
      known: { senderVendor: null },
    });
    expect(work).not.toHaveProperty("orderImportHold");
  });

  it("carries complete sibling reads only from the frozen roster without changing the current claim", async () => {
    const { party, retain } = await world();
    const at = Date.UTC(2026, 0, 15);
    const batch = await Promise.all(
      ["one", "two", "three", "outside"].map((id, index) =>
        retain(
          id,
          "Synthetic dispatch",
          "Delivery update " + id,
          sender,
          null,
          new Date(at + index * 60000),
        ),
      ),
    );
    const { owner } = await admit(party, batch.slice(0, 3));
    const claim = await claimMailImportWork(ctx.db, owner.id);
    if (claim.kind !== "email") throw new Error("Expected an Email");
    const current = claim.email.messageId;
    expect(claim.read?.content.bodyText).toBe("Delivery update " + current);
    const sibling = (messageId: string) =>
      claim.known?.siblings?.find(
        (row) => row.mailRead?.messageId === messageId,
      );
    const outside = sibling("outside");
    expect(outside).toBeDefined();
    expect(outside).not.toHaveProperty("evidence");
    for (const item of batch
      .slice(0, 3)
      .filter((item) => item.messageId !== current)) {
      expect(sibling(item.messageId)).toMatchObject({
        evidence: {
          checksum: item.rawChecksum,
          content: { bodyText: "Delivery update " + item.messageId },
        },
      });
    }
  });

  it("keeps large siblings available on demand without embedding partial text", async () => {
    const { party, retain } = await world();
    const batch = await Promise.all(
      ["one", "two"].map((id, index) =>
        retain(
          id,
          "Synthetic dispatch",
          "Delivery update " + id + "界".repeat(1600),
          sender,
          null,
          new Date(Date.UTC(2026, 0, 15, index)),
        ),
      ),
    );
    const { owner, pi } = await admit(party, batch);
    const claim = await claimMailImportWork(ctx.db, owner.id);
    if (claim.kind !== "email") throw new Error("Expected an Email");
    const lead = claim.known?.siblings?.[0];
    if (!lead?.mailRead) throw new Error("Expected a readable lead");
    expect(lead).not.toHaveProperty("evidence");
    expect(
      (await readMail(ctx.db, lead.mailRead, pi)).content.bodyText,
    ).toContain("界".repeat(1600));
  });

  it("offers a nearby retained confirmation without order keys as read-only evidence ahead of later mail", async () => {
    const { party, retain } = await world();
    const notice = await retain("notice", "Delivered", "Synthetic show");
    const at = notice.receivedAt!.getTime();
    const receipt = await retain(
      "confirmation",
      "Confirmation",
      "Synthetic show, two seats",
      sender,
      null,
      new Date(at - 516000),
    );
    const blocked = await retain("blocked", "Excluded", "Unrelated");
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "excluded" })
      .where(eq(emailTable.id, blocked.emailId));
    for (let n = 0; n < 9; n++)
      await retain(
        "later-" + n,
        "Later notice " + n,
        "Another show",
        sender,
        null,
        new Date(at + (n + 1) * 3600000),
      );
    const context = await readMailClaimContext(ctx.db, {
      mailboxId,
      emailId: notice.emailId,
      ledgerPartyId: party.id,
      receivedAt: notice.receivedAt,
      threadId: null,
      sender: notice.sender,
      orderKeys: [],
      trackingNumbers: [],
    });
    const lead = context.siblings.find((row) => row.subject === "Confirmation");
    expect(lead).toMatchObject({
      sharedOrderKey: false,
      sameThread: false,
      mailRead: { mailboxId, messageId: receipt.messageId },
    });
    expect(
      context.siblings.find((row) => row.subject === "Excluded")?.mailRead,
    ).toBeUndefined();
    const ref = lead?.mailRead;
    if (!ref) throw new Error("Missing confirmation");
    const { pi } = await admit(party, [notice]);
    await expect(readMail(ctx.db, ref, pi)).resolves.toMatchObject({
      boundToRun: false,
      content: { bodyText: "Synthetic show, two seats" },
    });
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: receipt.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "unknown",
            reason: "Synthetic context",
          },
        },
        pi,
      ),
    ).rejects.toThrow(/did not admit/);
  });

  it("ranks retained order-key leads ahead of unrelated sender traffic without crossing mailboxes", async () => {
    const { party, retain } = await world();
    const notice = await retain("delivery", "Delivered", "Order SYN-4900");
    const proof = await retain(
      "receipt",
      "Exact order",
      "Order SYN-4900",
      "seller@other.example",
    );
    const stale = await retain(
      "stale",
      "Old key",
      "Other order",
      "stale@other.example",
    );
    const other = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "another-mailbox",
      messageId: "other",
      subject: "Other mailbox",
      sender: "relay@other.example",
      checksum: "e".repeat(64),
      receivedAt: notice.receivedAt,
    });
    for (const row of [proof, stale, other]) {
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          orderKeys: ["syn4900"],
          mailKeysChecksum: row === stale ? "0".repeat(64) : row.rawChecksum,
        })
        .where(eq(emailTable.orderMailId, row.id));
    }
    for (let i = 0; i < 9; i++)
      await retain("noise-" + i, "Other delivery " + i, "Unrelated");
    const context = await readMailClaimContext(ctx.db, {
      mailboxId: notice.mailboxId,
      emailId: notice.emailId,
      ledgerPartyId: party.id,
      receivedAt: notice.receivedAt,
      threadId: null,
      sender: notice.sender,
      orderKeys: ["syn4900"],
      trackingNumbers: [],
    });
    expect(context.siblings).toHaveLength(8);
    expect(context.siblings[0]).toMatchObject({
      subject: "Exact order",
      sameThread: false,
      sharedOrderKey: true,
    });
    expect(
      context.siblings
        .slice(1)
        .every((row) => row.subject?.startsWith("Other delivery")),
    ).toBe(true);
    const { pi } = await admit(party, [notice]);
    const ref = context.siblings[0]?.mailRead;
    expect(ref).toEqual({ mailboxId, messageId: proof.messageId });
    if (!ref) throw new Error("Missing contextual mail read");
    await expect(readMail(ctx.db, ref, pi)).resolves.toMatchObject({
      boundToRun: false,
      checksum: proof.rawChecksum,
      content: { bodyText: "Order SYN-4900" },
    });
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: proof.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "unknown",
            reason: "Synthetic context",
          },
        },
        pi,
      ),
    ).rejects.toThrow(/did not admit/);
    expect(context.siblings.slice(1).every((row) => !row.mailRead)).toBe(true);
  });

  async function admit(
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

  const emailOf = async (source: RetainedMail) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, source.id));
    if (!row) throw new Error("Synthetic Email missing");
    return row;
  };

  async function linkRows(source: RetainedMail) {
    const events = await getDb(ctx.db)
      .select({ id: orderMailEvent.id, event: orderMailEvent.event })
      .from(orderMailEvent)
      .where(eq(orderMailEvent.orderMailId, source.id));
    const links = events.length
      ? await getDb(ctx.db)
          .select({
            decision: activeEmailPurchaseDecision.decision,
            evidenceChecksum: activeEmailPurchaseDecision.evidenceChecksum,
            proposedBy: activeEmailPurchaseDecision.proposedBy,
          })
          .from(activeEmailPurchaseDecision)
          .where(
            inArray(
              activeEmailPurchaseDecision.eventId,
              events.map((event) => event.id),
            ),
          )
      : [];
    const email = await emailOf(source);
    const outcomes = await getDb(ctx.db)
      .select({ result: runOperation.result })
      .from(runOperation)
      .where(eq(runOperation.kind, "target_outcome"));
    const target = outcomes
      .map(({ result }) => runTargetOutcomeReceipt.parse(result).target)
      .filter((row) => row.entityId === email.id)
      .map(({ state, outcome, warning, targetFingerprint }) => ({
        state,
        outcome,
        warning,
        fingerprint: targetFingerprint === source.rawChecksum,
      }));
    return {
      events: events.map(({ event }) => event),
      links,
      email: {
        status: email.status,
        classification: email.classification,
        classificationStage: email.classificationStage,
      },
      target,
    };
  }

  const sharedStoreMail = [
    ["names the store by its own order", {}],
    ["fails the provider's check", { auth: "dmarc=fail" }],
    ["has no provider result", { auth: null }],
    ["is a forwarded copy", { forwarded: true }],
    ["comes from a relay subdomain", { host: "relay.mall.example" }],
    ["prints two orders", { also: "SYN-7002" }],
    ["matches a sister store's order too", { sister: true }],
    ["matches another member's order", { anotherBuyer: true }],
    ["comes from an address two stores use", { twoStores: true }],
    [
      "matches an order of the address's other store too",
      { twoStores: true, elsewhere: true },
    ],
    [
      "comes from an address the member ruled out",
      { twoStores: true, excluded: true },
    ],
    ["matches only a much older order", { date: "2026-01-02" }],
    ["links to its own order", { linked: "SYN-7001" }],
    ["links to another order", { linked: "SYN-7002" }],
  ] as const;
  it.each(
    [true, false].flatMap((indexed) =>
      sharedStoreMail.map(([name, options]) => ({ name, options, indexed })),
    ),
  )(
    "offers a link for mail from a domain several stores share only when proven: it $name (indexed: $indexed)",
    async ({ options, indexed }) => {
      const number = (id: string) => (indexed ? id : `${id}00`);
      const {
        auth = "dmarc=pass",
        forwarded,
        host = "mall.example",
        also,
        sister,
        anotherBuyer,
        twoStores,
        elsewhere,
        excluded,
        date = "2026-09-18",
        linked,
      }: {
        auth?: string | null;
        forwarded?: boolean;
        host?: string;
        also?: string;
        sister?: boolean;
        anotherBuyer?: boolean;
        twoStores?: boolean;
        elsewhere?: boolean;
        excluded?: boolean;
        date?: string;
        linked?: string;
      } = options;
      const { party, itemize } = await world();
      const [store, other] = await Promise.all(
        ["Synthetic Mall", "Synthetic Mall Books"].map((name) =>
          insertWithShortcode(ctx.db, "vendor", {
            name,
            website: "https://mall.example",
          }),
        ),
      );
      const buyer = anotherBuyer
        ? await insertWithShortcode(ctx.db, "ledgerParty", {
            name: "Synthetic second buyer",
            kind: "member",
          })
        : party;
      const accounts = new Map<string, { shortcode: string }>();
      const place = async (
        vendor: NonNullable<typeof store>,
        orderId = number("SYN-7001"),
      ) => {
        const account =
          accounts.get(vendor.id) ??
          (await insertWithShortcode(ctx.db, "vendorAccount", {
            vendorId: vendor.id,
            ledgerPartyId: buyer.id,
          }));
        accounts.set(vendor.id, account);
        return createRepoIdentity(ctx, "purchase", {
          vendorId: vendor.shortcode,
          vendorAccountId: account.shortcode,
          orderId,
          date,
        });
      };
      const target = (await place(store!)).output.id;
      if (sister) await place(other!);
      const from = `Synthetic Mall <update@${host}>`;
      if (twoStores) {
        // Its accepted receipts name a store on another domain as well.
        const grocer = await insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic Grocer",
          website: "https://grocer.example",
          ...(excluded && {
            orderEmailSenderPolicies: { [`update@${host}`]: "excluded" },
          }),
        });
        const sellers = excluded ? [grocer] : [store!, grocer];
        for (const [index, vendor] of sellers.entries()) {
          const orderId = `SYN-710${index}`;
          const bought = await place(vendor, orderId);
          const mail = await retainedMailFixture(ctx.db, {
            ledgerPartyId: party.id,
            mailboxId,
            messageId: `receipt-${index}`,
            sender: from,
            checksum: String(index + 1).repeat(64),
          });
          await itemize(bought.entityId, orderId, {
            mail,
            vendorId: vendor.id,
          });
        }
        if (elsewhere) await place(grocer);
      }
      expect(
        await readSenderAttributions(ctx.db, [`update@${host}`]),
      ).toMatchObject([
        { state: excluded ? "excluded" : twoStores ? "shared" : "unmapped" },
      ]);
      // A payment notice still cannot take its issuer from a shared address.
      expect(await senderWebsiteVendors(ctx.db, from)).toHaveLength(
        twoStores ? 0 : 2,
      );
      const bodyText = ["SYN-7001", also]
        .flatMap((id) =>
          id
            ? [
                `${indexed ? "Order #" : "Kettle, "}${number(id)} was delivered.`,
              ]
            : [],
        )
        .join("\n");
      const track = encodeURIComponent(
        `https://mall.example/track?orderId=${number(linked ?? "")}`,
      );
      const notice = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "shared-domain",
        sender: from,
        subject: "Delivered: synthetic kettle",
        checksum: "7".repeat(64),
        content: {
          snippet: null,
          bodyText,
          bodyHtml: linked
            ? `<p>${bodyText}</p><a href="https://mall.example/go?u=${track}">Track package</a>`
            : null,
          headers: {
            from,
            to: "member@mailbox.example",
            ...(auth && {
              "authentication-results": `mx.google.com; ${auth} header.from=${host}`,
            }),
            ...(forwarded && {
              "x-forwarded-for": "a@one.example b@two.example",
            }),
          },
        },
      });
      const { owner, pi } = await admit(party, [notice]);
      const work = await claimMailImportWork(ctx.db, owner.id);
      const proven =
        linked === "SYN-7001" ||
        ["", "twoStores"].includes(Object.keys(options).join());
      expect(work).toMatchObject({
        kind: "email",
        known: {
          senderVendor: proven ? { id: store!.shortcode } : null,
          orderIds: indexed ? ["SYN-7001", also].filter(Boolean) : [],
          linkablePurchaseIds: proven ? [target] : [],
        },
      });
      // Such mail links, or waits. It never books or changes an order.
      expect(work).toHaveProperty(
        "orderImportHold",
        expect.stringContaining(proven ? "a link and no import" : "Vendor"),
      );
      expect(claimImportTool(work)).toBe("purchase_import.mail_resolve");
      if (!proven) return;
      const orders = () =>
        Promise.all([
          getDb(ctx.db)
            .select({
              id: purchase.shortcode,
              date: purchase.date,
              total: purchase.statedTotal,
            })
            .from(purchase),
          getDb(ctx.db)
            .select({ id: expense.id, cost: expense.cost })
            .from(expense),
        ]);
      const before = await orders();
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: notice.messageId,
          checksum: notice.rawChecksum,
          disposition: {
            kind: "linked",
            event: "delivered",
            purchaseIds: [target],
          },
        },
        pi,
        undefined,
        recipient,
      );
      expect(await linkRows(notice)).toMatchObject({
        links: [{ decision: "linked", proposedBy: "agent" }],
        email: { status: "completed" },
      });
      expect(await orders()).toEqual(before);
    },
  );

  it.each([
    ["prints it as a word", "Kettle [SYN-800100] delivered", {}, true],
    ["prints it after a mark", "Kettle \u200eSYN-800100 delivered", {}, true],
    ["prints a short number", "Kettle SYN-8001 delivered", {}, false],
    ["prints a longer number", "Kettle 9-SYN-800100 delivered", {}, false],
    [
      "has it only in a printed link",
      "Kettle https://rule-shop.example.test/orders/SYN-800100 delivered",
      {},
      "by link",
    ],
    [
      "has it only behind a link",
      "Your kettle refund",
      { linked: "SYN-800100" },
      "by link",
    ],
    [
      "has it behind a link and prints a number that a later order gets",
      "Your kettle refund for kettle 70-800300",
      { linked: "SYN-800100", subject: "Your refund", later: "70-800300" },
      "by link",
    ],
    [
      "has it behind a link, but fails the provider's check",
      "Your kettle refund",
      { linked: "SYN-800100", auth: "fail" },
      false,
    ],
    [
      "ships a package and links to buy again",
      "Your order has shipped. Tracking: 1Z999AA10123456784",
      { html: `<a href="${shop}/orders/SYN-800100">Buy again</a>` },
      "by link",
    ],
    [
      "ships a package that the order already has",
      "Your order has shipped. Tracking: 1Z999AA10123456784",
      { html: `<a href="${shop}/orders/SYN-800100">Order</a>`, parcel: true },
      "by parcel",
    ],
    [
      "ships a package and links to reorder",
      "Your order has shipped. Tracking: 1Z999AA10123456784",
      { html: `<a href="${shop}/reorder/SYN-800100">Buy again</a>` },
      false,
    ],
    [
      "links to two orders, one that Cubby does not know",
      "Orders delivered. Weight 42.00 lbs.",
      {
        html: `<a href="${shop}/orders/SYN-800100">1</a><a href="${shop}/orders/70-8003">2</a>`,
      },
      false,
    ],
    [
      "quotes a reply with a link to another site",
      "Thanks, we updated your preferences.",
      {
        html: `<blockquote class="gmail_quote"><a href="https://other.invalid/?orderId=SYN-800100">click</a></blockquote>`,
      },
      false,
    ],
    [
      "comes from a carrier",
      "Kettle SYN-800100 delivered",
      { from: "Synthetic Parcels <notice@carrier.example>" },
      false,
    ],
    [
      "fails the provider's check",
      "Kettle SYN-800100 delivered",
      { auth: "fail" },
      false,
    ],
    [
      "comes years after the order",
      "Kettle SYN-800100 delivered",
      { date: "2023-09-18" },
      false,
    ],
    [
      "prints two orders of different forms",
      "Kettle SYN-800100 and 70-800300 delivered",
      { second: "70-800300" },
      false,
    ],
    [
      "links to another order",
      "Kettle SYN-800100 delivered",
      { linked: "SYN-800200" },
      false,
    ],
    [
      "prints a number another store has too",
      "Kettle SYN-800100 delivered",
      { elsewhere: true },
      false,
    ],
  ])(
    "offers a link for a number outside the index only when the store's mail %s",
    async (_name, bodyText, options, offered) => {
      const {
        from,
        auth,
        date,
        linked,
        elsewhere,
        second,
        html,
        parcel,
        subject,
        later,
      } = {
        from: sender,
        auth: "pass",
        date: "2026-09-18",
        linked: "",
        elsewhere: false,
        second: "SYN-8001",
        html: "",
        parcel: false,
        subject: "Delivered: synthetic kettle",
        later: "",
        ...options,
      };
      const link =
        html || (linked && `<a href="${shop}/go?order=${linked}">Details</a>`);
      const { party, order } = await world();
      const target = await order("SYN-800100", date);
      await order(second, date);
      const addParcel = async () => {
        const { id } = await insertWithShortcode(ctx.db, "shipment", {
          name: "Synthetic parcel",
          purchaseId: target.id,
        });
        await getDb(ctx.db)
          .update(shipment)
          .set({ trackingNumber: "1Z999AA10123456784" })
          .where(eq(shipment.id, id));
      };
      if (parcel) await addParcel();
      if (elsewhere) {
        const other = await insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic Other Shop",
        });
        await createRepoIdentity(ctx, "purchase", {
          vendorId: other.shortcode,
          orderId: "SYN-800100",
          date,
        });
      }
      const notice = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "unindexed-number",
        sender: from,
        subject,
        checksum: "8".repeat(64),
        content: {
          snippet: null,
          bodyText,
          bodyHtml: link ? `<p>${bodyText}</p>${link}` : null,
          headers: {
            from,
            to: "member@mailbox.example",
            "authentication-results": `mx.google.com; dmarc=${auth} header.from=${from.replace(/.*@|>/gu, "")}`,
          },
        },
      });
      const byLink = offered === "by link";
      const reopen = async (runId: typeof run.$inferSelect.id) => {
        await getDb(ctx.db)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, runId));
        await getDb(ctx.db)
          .update(emailTable)
          .set({ status: "unsettled", runId: null })
          .where(eq(emailTable.orderMailId, notice.id));
      };
      const claimed = async (alsoLinkable: string[] = []) => {
        const { owner, pi } = await admit(party, [notice]);
        const work = await claimMailImportWork(ctx.db, owner.id);
        expect(work).toMatchObject({
          known: {
            orderIds: [],
            linkablePurchaseIds: offered
              ? [target.shortcode, ...alsoLinkable].sort()
              : [],
            ...(byLink && { linkedOrder: { purchaseId: target.shortcode } }),
          },
        });
        expect(JSON.stringify(work).includes('"linkedOrder"')).toBe(byLink);
        return { owner, pi };
      };
      const { owner, pi } = await claimed();
      if (!byLink) return;
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: notice.messageId,
          checksum: notice.rawChecksum,
          disposition: {
            kind: "linked",
            event: "other",
            purchaseIds: [target.shortcode],
          },
        },
        pi,
        undefined,
        recipient,
      );
      // Read again, no rule records the delivery on the link that Pi made.
      const events = async () =>
        (
          await getDb(ctx.db)
            .select({ event: orderMailEvent.event })
            .from(orderMailEvent)
            .where(eq(orderMailEvent.orderMailId, notice.id))
        ).map(({ event }) => event);
      await reopen(owner.id);
      // The parcel can be on the order only because Pi linked its mail.
      const tracked = bodyText.includes("Tracking");
      if (tracked) await addParcel();
      const again = await claimed();
      // Nor when the number then names another order too, or was corrected.
      const other = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Later Shop",
      });
      await createRepoIdentity(ctx, "purchase", {
        vendorId: other.shortcode,
        orderId: "SYN-800100",
        date,
      });
      const next = later ? [(await order(later, date)).shortcode] : [];
      await reopen(again.owner.id);
      const third = await claimed(next);
      await getDb(ctx.db)
        .update(purchase)
        .set({ orderId: "SYN-800109" })
        .where(eq(purchase.id, target.id));
      await reopen(third.owner.id);
      const fourth = await claimed(next);
      expect(await events()).toEqual(["other"]);
      expect(await getDb(ctx.db).select().from(shipmentObservation)).toEqual(
        [],
      );
      // A link that the member made keeps its rights: a rule may settle it.
      const [held] = await readEmailPurchaseLinks(
        ctx.db,
        [(await emailOf(notice)).id],
        null,
      ).then((all) => [...all.values()].flat());
      await decideEmailPurchase(
        ctx.db,
        {
          id: parseShortcodeFor("email", (await emailOf(notice)).shortcode),
          purchaseId: parseShortcodeFor("purchase", target.shortcode),
          choiceBasis: held!.choiceBasis!,
          expectedChecksum: notice.rawChecksum,
          decision: "linked",
        },
        ctx.actor,
      );
      await reopen(fourth.owner.id);
      const { owner: last } = await admit(party, [notice]);
      // A mail with a parcel number or without an event always goes to Pi.
      const work = await claimMailImportWork(ctx.db, last.id);
      const toPi = tracked || Boolean(later);
      expect(work.kind).toBe(toPi ? "email" : "none");
      expect(JSON.stringify(work)).not.toContain('"linkedOrder"');
      expect((await events()).includes("delivered")).toBe(!toPi);
    },
  );

  it("waits instead of asking about an order when no charge is offered", async () => {
    const { party, seller, order, retain } = await world();
    const ask = async (orderId: string) => {
      const text = `Order ${orderId}`;
      const notice = await retain(`ask-${orderId}`, text, text);
      const { owner, pi } = await admit(party, [notice]);
      await claimMailImportWork(ctx.db, owner.id);
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: notice.messageId,
          checksum: notice.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "member_decision",
            question: "purchase_link",
            waitingOn: {
              kind: "order",
              orderId,
              vendorId: seller.shortcode,
            },
            reason: "Synthetic question.",
          },
        },
        pi,
      );
      const { id } = await emailOf(notice);
      return (await loadEmailImportOutcomes(ctx.db, [{ id }])).get(id);
    };
    expect(await ask("SYN-7101")).toMatchObject({
      outcome: "waiting",
      category: "missing_evidence",
      waitingOn: { kind: "order", orderId: "SYN-7101" },
    });
    // Waiting for an order that a Purchase has would name nothing new.
    await order("SYN-7102");
    expect(await ask("SYN-7102")).toMatchObject({
      outcome: "needs_research",
      category: "missing_evidence",
      waitingOn: null,
    });
  });

  it("keeps Shop matches on the proven seller and identifies a purchase assigned to another buyer", async () => {
    const { party, seller, retain, order } = await world();
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic second buyer",
      kind: "member",
    });
    const otherSeller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic other shop",
    });
    const target = await order("SYN-4012");
    await getDb(ctx.db)
      .update(purchase)
      .set({ purchaserOverrideId: other.id })
      .where(eq(purchase.id, target.id));
    for (const vendor of [seller, otherSeller]) {
      await insertWithShortcode(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        linkedPurchaseId: vendor === seller ? target.id : null,
        vendorId: vendor.id,
        shopOrderId: "synthetic-" + vendor.shortcode,
        source: "shopify",
        displayName: "SYN-4012",
        rawPayload: {},
      });
    }
    const notice = await retain(
      "different-buyer",
      "Refund for order SYN-4012",
      "Refund for order #SYN-4012.",
    );
    const { owner } = await admit(party, [notice]);
    const work = await claimMailImportWork(ctx.db, owner.id);
    expect(work).toMatchObject({
      kind: "email",
      known: {
        orderIds: ["SYN-4012"],
        senderVendor: { id: seller.shortcode },
        purchases: [{ id: target.shortcode, ownAccount: false }],
        linkablePurchaseIds: [target.shortcode],
        shopOrders: [
          {
            displayName: "SYN-4012",
            purchaseId: target.shortcode,
            anotherBuyer: true,
          },
        ],
      },
    });
  });

  it("settles a household alert on another member's parcel without linking their purchase to the notice", async () => {
    const { party, seller, retain } = await world();
    const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: buyer.id,
    });
    const target = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      vendorAccountId: account.id,
      orderId: "SYN-4211",
    });
    const trackingNumber = "100000000401";
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/parcel",
          capturedAt: "2026-09-19T12:00:00Z",
          content: trackingNumber,
          externalKey: "synthetic-parcel",
        },
        purchaseId: parseShortcodeFor("purchase", target.shortcode),
        shipments: [
          {
            purpose: "incoming",
            carrierName: "FedEx",
            trackingNumber,
            carrierId: null,
            extraTrackingNumbers: [],
            shipmentId: null,
            sourceShipmentKey: trackingNumber,
            distinctPackageEvidence: null,
            observations: [
              {
                sourceEventKey: null,
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-09-18" },
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "FedEx",
                trackingNumber,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const notice = await retain(
      "household-alert",
      "Your shipment is on the way " + trackingNumber,
      "Tracking number " +
        trackingNumber +
        "\nScheduled delivery: September 22, 2026",
      "FedEx Tracking <TrackingUpdates@fedex.com>",
    );
    const context = {
      mailboxId: notice.mailboxId,
      emailId: notice.emailId,
      receivedAt: notice.receivedAt,
      threadId: null,
      sender: null,
      orderKeys: [],
      trackingNumbers: [trackingNumber],
    };
    const forParty = (ledgerPartyId: string) =>
      readMailClaimContext(ctx.db, { ...context, ledgerPartyId });
    expect((await forParty(buyer.id)).shipments).toMatchObject([
      { purchaseId: target.shortcode, anotherBuyer: false },
    ]);
    expect((await forParty(party.id)).shipments).toMatchObject([
      { purchaseId: target.shortcode, anotherBuyer: true },
    ]);
    const { owner } = await admit(party, [notice]);
    expect(await claimMailImportWork(ctx.db, owner.id)).toEqual({
      kind: "none",
    });
    expect(await linkRows(notice)).toMatchObject({
      links: [],
      email: { status: "completed" },
    });
    expect(
      await getDb(ctx.db)
        .select({ purchaseId: shipment.purchaseId })
        .from(shipment),
    ).toEqual([{ purchaseId: target.id }]);
  });

  // An exact link spends no coordinator, so it must be unambiguous and must
  // not drop the package evidence the coordinator would have extracted.
  it("links a tracked notice by its sender's exact order key with its package, leaving conflicting evidence to the coordinator", async () => {
    const { party, order, retain } = await world();
    const target = await order("#syn-4001");
    const other = await order("SYN-4002");
    const tracked = await retain(
      "exact-tracked",
      "Your order SYN-4001 has shipped",
      "Order #SYN-4001 is on its way via UPS. Tracking number: 1Z999AA10123456784",
    );
    // Its order key names one Purchase, its tracking another's package.
    const conflicting = await retain(
      "exact-conflicting",
      "Your order SYN-4002 has shipped",
      "Order #SYN-4002 is on its way via UPS. Tracking number: 1Z999AA10123456784",
    );
    const { owner } = await admit(party, [tracked, conflicting]);

    expect(await claimMailImportWork(ctx.db, owner.id)).toMatchObject({
      kind: "email",
      email: { messageId: conflicting.messageId },
    });
    expect(await linkRows(tracked)).toMatchObject({
      events: ["shipped"],
      links: [
        expect.objectContaining({
          decision: "linked",
          proposedBy: "heuristic",
        }),
      ],
      email: { status: "completed" },
    });
    expect(
      await getDb(ctx.db)
        .select({
          tracking: shipment.trackingNumber,
          purchase: shipment.purchaseId,
        })
        .from(shipment),
    ).toEqual([{ tracking: "1Z999AA10123456784", purchase: target.id }]);
    expect(await linkRows(conflicting)).toMatchObject({
      links: [],
      email: { status: "researching" },
    });
    expect(other.id).not.toBe(target.id);
    expect(await emailOf(tracked)).toMatchObject({
      orderKeys: expect.arrayContaining(["SYN-4001"]),
      trackingKeys: [{ carrier: "UPS", number: "1Z999AA10123456784" }],
      mailKeysChecksum: tracked.rawChecksum,
    });
  });

  // A notice that arrives before its order holds the order number on one
  // Purchase, so the confirmation later itemizes it instead of a second one.
  it("creates the empty Purchase a shipped notice's order names and links its package", async () => {
    const { party, seller, retain } = await world();
    const today = householdLocalDate();
    const from = shiftPlainDate(today, 2);
    const until = shiftPlainDate(today, 4);
    const markup = {
      "@type": "ParcelDelivery",
      trackingNumber: "1Z999AA10123456791",
      carrier: { name: "UPS" },
      deliveryStatus: "OrderInTransit",
      expectedArrivalFrom: from,
      expectedArrivalUntil: until,
      partOfOrder: { orderNumber: "SYN-5001" },
    };
    const notice = await retain(
      "notice-first",
      "Your order SYN-5001 has shipped",
      "Order #SYN-5001 is on its way via UPS. Tracking number: 1Z999AA10123456791",
      undefined,
      `<script type="application/ld+json">${JSON.stringify(markup)}</script>`,
    );
    const { owner } = await admit(party, [notice]);
    await updateEmailStateWhere(
      ctx.db,
      { classification: "related", classificationStage: "decision" },
      eq(emailTable.runId, owner.id),
    );

    expect(await claimMailImportWork(ctx.db, owner.id)).toEqual({
      kind: "none",
    });
    const created = await getDb(ctx.db)
      .select({
        id: purchase.id,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        runId: purchase.runId,
      })
      .from(purchase)
      .where(eq(purchase.vendorId, seller.id));
    expect(created).toEqual([
      expect.objectContaining({ orderId: "SYN-5001", runId: owner.id }),
    ]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.purchaseId, created[0]!.id)),
    ).toEqual([]);
    expect(await linkRows(notice)).toMatchObject({
      events: ["shipped"],
      links: [expect.objectContaining({ decision: "linked" })],
      email: { status: "completed" },
    });
    expect(
      await getDb(ctx.db)
        .select({
          tracking: shipment.trackingNumber,
          purchase: shipment.purchaseId,
        })
        .from(shipment),
    ).toEqual([{ tracking: "1Z999AA10123456791", purchase: created[0]!.id }]);
    const observations = await getDb(ctx.db)
      .select({ event: shipmentObservation.event })
      .from(shipmentObservation);
    expect(observations.map(({ event }) => event)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "vendor_shipped",
          timeBasis: "notification_received",
        }),
        expect.objectContaining({
          kind: "delivered",
          timeBasis: "estimate",
          sourceEventKey: `estimate:${until}`,
          estimateBounds: { from, until },
        }),
      ]),
    );
  });

  // A rule link must never pick a side of contradicting evidence or record
  // package states it cannot prove.
  it("leaves contradicting accounts, several packages and unrecognised tracking to the coordinator", async () => {
    const { party, seller, order, retain } = await world();
    const own = await order("SYN-5001");
    // The member's own exact notice links first and records its package.
    const seed = await retain(
      "rule-seed",
      "Your order SYN-5001 has shipped",
      "Order #SYN-5001 is on its way via UPS. Tracking number: 1Z999AA10123456784",
    );
    const neighbour = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic neighbouring member",
      kind: "member",
    });
    const neighbourAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      {
        vendorId: seller.id,
        ledgerPartyId: neighbour.id,
      },
    );
    const foreign = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.shortcode,
      vendorAccountId: neighbourAccount.shortcode,
      orderId: "SYN-5002",
    });
    // Tracking names this member's Purchase, the order number another member's.
    const contradicting = await retain(
      "rule-contradicting",
      "Your order SYN-5002 has shipped",
      "Order #SYN-5002 is on its way via UPS. Tracking number: 1Z999AA10123456784",
    );
    const twoPackages = await retain(
      "rule-two-packages",
      "Your order SYN-5001 has shipped",
      "Order #SYN-5001 ships in two boxes via UPS. Tracking numbers: 1Z999AA10123456784 and 1Z999AA10123456791",
    );
    const unknownCarrier = await retain(
      "rule-unknown-carrier",
      "Your order SYN-5001 has shipped",
      "Order #SYN-5001 is on its way via UPS. Tracking number: 1Z999AA10123456784. Customs tracking: LX1234567890CN",
    );
    // A separated reference no carrier format recognises is a second package.
    const separated = await retain(
      "rule-separated-reference",
      "Your order SYN-5001 has shipped",
      "Tracking: 1Z999AA10123456784. Second package tracking: AB12-3456-7890",
    );
    const separatedAcrossLines = await retain(
      "rule-separated-across-lines",
      "Your order SYN-5001 has shipped",
      "Tracking: 1Z999AA10123456784. Second package tracking:\nAB12-3456-7890",
    );
    const shortReference = await retain(
      "rule-short-reference",
      "Your order SYN-5001 has shipped",
      "Tracking: 1Z999AA10123456784. Second package tracking: AB-1234567",
    );
    const { owner, pi } = await admit(party, [
      seed,
      contradicting,
      twoPackages,
      unknownCarrier,
      separated,
      separatedAcrossLines,
      shortReference,
    ]);

    const sources = new Map(
      [
        contradicting,
        twoPackages,
        unknownCarrier,
        separated,
        separatedAcrossLines,
        shortReference,
      ].map((source) => [source.messageId, source]),
    );
    let sharedOrder: unknown;
    const claimed: string[] = [];
    for (;;) {
      const work = await claimMailImportWork(ctx.db, owner.id);
      if (work.kind === "none") break;
      claimed.push(work.email.messageId);
      if (work.email.messageId === contradicting.messageId)
        sharedOrder = work.known?.purchases;
      // Each one reached the coordinator unlinked.
      expect(
        (await linkRows(sources.get(work.email.messageId)!)).links,
      ).toEqual([]);
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: work.email.messageId,
          checksum: work.email.checksum,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            reason: "Synthetic contradicting package evidence.",
          },
        },
        pi,
      );
    }
    expect(sharedOrder).toContainEqual(
      expect.objectContaining({
        id: foreign.output.id,
        basis: "order_id",
        ownAccount: false,
      }),
    );
    expect(claimed).toEqual([
      contradicting.messageId,
      twoPackages.messageId,
      unknownCarrier.messageId,
      separated.messageId,
      separatedAcrossLines.messageId,
      shortReference.messageId,
    ]);
    expect(await linkRows(seed)).toMatchObject({
      email: { status: "completed" },
    });
    expect(
      await getDb(ctx.db)
        .select({
          tracking: shipment.trackingNumber,
          purchase: shipment.purchaseId,
        })
        .from(shipment),
    ).toEqual([{ tracking: "1Z999AA10123456784", purchase: own.id }]);
  });

  it("hands lifecycle evidence to the coordinator while settling confident unrelated Emails", async () => {
    const { party, seller, order, retain, itemize } = await world();
    const ruleTarget = await order("SYN-2001");
    await itemize(ruleTarget.id, "rule-order-SYN-2001");
    const controlTarget = await order("SYN-2002");
    const ruleShipped = await retain(
      "rule-shipped",
      "Your order SYN-2001 has shipped",
      "Order #SYN-2001 is on its way. Track your package.",
    );
    const controlShipped = await retain(
      "control-shipped",
      "Your order SYN-2002 has shipped",
      "Order #SYN-2002 is on its way. Track your package.",
    );
    // From a sender that proves no Vendor: a known Vendor's Email classified
    // unrelated still goes to the coordinator.
    const newsletter = await retain(
      "rule-newsletter",
      "Synthetic garden newsletter",
      "Seasonal planting tips from the synthetic garden club.",
      "Garden Club <club@garden-club.example.test>",
    );
    await updateEmailStateWhere(
      ctx.db,
      {
        classification: "unrelated",
        classificationStage: "decision",
        classificationReason: "Synthetic newsletter",
      },
      eq(emailTable.orderMailId, newsletter.id),
    );
    const refund = await retain(
      "coordinator-refund",
      "Your refund for order SYN-2001",
      "Refund issued for order #SYN-2001: USD 4.00 returned to your card.",
    );
    const { owner, pi } = await admit(party, [
      ruleShipped,
      controlShipped,
      newsletter,
      refund,
    ]);

    const timing = vi.spyOn(
      await import("~/server/observability/isolate-activity"),
      "memoryCheckpoint",
    );
    // The coordinator's own link of an equivalent notice is the control.
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: controlShipped.messageId,
        checksum: controlShipped.rawChecksum,
        disposition: {
          kind: "linked",
          event: "shipped",
          purchaseIds: [controlTarget.shortcode],
        },
      },
      pi,
      undefined,
      recipient,
    );

    const sample = timing.mock.calls.find(
      ([stage]) => stage === "mail.resolve",
    );
    timing.mockRestore();
    expect(sample?.[2]).toBe(owner.id);
    expect(sample?.[1]).toMatchObject({
      prepareMs: expect.any(Number),
      lockWaitMs: expect.any(Number),
      lockHoldMs: expect.any(Number),
      writeMs: expect.any(Number),
      associationsMs: expect.any(Number),
      elapsedMs: expect.any(Number),
    });
    const claimed: string[] = [];
    for (let claim = 0; claim < 4; claim += 1) {
      const work = await claimMailImportWork(ctx.db, owner.id);
      if (work.kind === "none") break;
      claimed.push(work.email.messageId);
      // The agent's tool step accepts only JSON: no `undefined` fields.
      const wirePayload = JSON.stringify(work);
      expect(JSON.parse(wirePayload)).toStrictEqual(work);
      expect(work).toMatchObject({
        read: { messageId: work.email.messageId, boundToRun: true },
        known: {
          senderVendor: { id: seller.shortcode, name: seller.name },
          orderIds: expect.arrayContaining(["SYN-2001"]),
          purchases: [{ id: ruleTarget.shortcode, imported: true }],
        },
      });
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: work.email.messageId,
          checksum: work.read!.checksum,
          disposition: {
            kind: "unresolved",
            category: "missing_evidence",
            reason: "Synthetic package or refund needs evidence review.",
          },
        },
        pi,
      );
      const receipts = await getDb(ctx.db)
        .select({ result: runOperation.result })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, owner.id),
            eq(runOperation.kind, "target_outcome"),
          ),
        );
      const retained = receipts.flatMap(({ result }) => {
        const parsed = storedMailOutcome.safeParse(result);
        return parsed.success &&
          parsed.data.mailOutcome.checksum === work.read!.checksum
          ? [parsed.data.mailOutcome.judgment]
          : [];
      });
      // The Evidence wait names the one order the Email prints.
      expect(retained).toContainEqual({
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic package or refund needs evidence review.",
        waitingOn: { kind: "order", orderId: "SYN-2001", vendorId: null },
      });
      const settled =
        work.email.messageId === ruleShipped.messageId ? ruleShipped : refund;
      expect((await emailOf(settled)).status).toBe("unsettled");
    }
    expect(claimed).toEqual([ruleShipped.messageId, refund.messageId]);
    expect(await linkRows(ruleShipped)).toMatchObject({
      events: [],
      links: [],
      email: { status: "unsettled" },
    });

    const unrelated = await linkRows(newsletter);
    expect(unrelated).toMatchObject({
      events: [],
      email: {
        status: "completed",
        classification: "unrelated",
        classificationStage: "resolution",
      },
      target: [{ state: "completed", outcome: "verified", fingerprint: true }],
    });
    const newsletterEmail = await emailOf(newsletter);
    expect(newsletterEmail.contentClearedAt).not.toBeNull();
    const [cleared] = await getDb(ctx.db)
      .select({
        contentObjectKey: orderMail.contentObjectKey,
        hasRetainedText: orderMail.hasRetainedText,
        hasRetainedBody: orderMail.hasRetainedBody,
      })
      .from(orderMail)
      .where(eq(orderMail.id, newsletter.id));
    expect(cleared).toEqual({
      contentObjectKey: null,
      hasRetainedText: false,
      hasRetainedBody: false,
    });
    const [resolution] = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation)
      .where(
        and(
          eq(emailClassificationObservation.emailId, newsletterEmail.id),
          eq(emailClassificationObservation.stage, "resolution"),
        ),
      );
    expect(resolution?.promptVersion).toBe(MAIL_IMPORT_RULE_REVISION);

    // A later claim finds nothing and repeats no rule outcome.
    const before = await Promise.all(
      [ruleShipped, newsletter].map((source) => linkRows(source)),
    );
    expect(await claimMailImportWork(ctx.db, owner.id)).toEqual({
      kind: "none",
    });
    expect(
      await Promise.all(
        [ruleShipped, newsletter].map((source) => linkRows(source)),
      ),
    ).toEqual(before);
    expect(recipient).toHaveBeenCalledTimes(1);
  });
  it("carries unchanged-evidence budgets into successor Runs and preserves replay at the limit", async () => {
    const { party, seller, order, retain } = await world();
    const target = await order("SYN-BUDGET-1");
    const wrongTarget = await order("SYN-WRONG-1");
    const source = await retain(
      "attempt-budget",
      "Synthetic order evidence",
      "Order SYN-BUDGET-1 placed 2026-01-02. Synthetic mug USD 12.00. Total USD 12.00.",
    );
    const first = await admit(party, [source]);
    async function claim(owner: typeof first.owner) {
      await getDb(ctx.db)
        .update(run)
        .set({ dispatchEventId: `synthetic-generation:${owner.id}` })
        .where(eq(run.id, owner.id));
      const result = await claimMailImportWork(ctx.db, owner.id);
      const parsed = z.object({ evidenceVersion: z.string() }).parse(result);
      await insertOperation(getDb(ctx.db), {
        runId: runEntityId.parse(owner.id),
        operationId: "synthetic-claim",
        kind: "claim_next_work",
        inputFingerprint: "synthetic",
        state: "completed",
        result,
      });
      return {
        mailboxId,
        messageId: source.messageId,
        checksum: source.rawChecksum,
        evidenceVersion: parsed.evidenceVersion,
      };
    }
    const evidence = await claim(first.owner);
    const request = {
      source: evidence,
      generation: `synthetic-generation:${first.owner.id}`,
      stage: "primary" as const,
      action: "admit" as const,
      identity: "initial",
      invocation: "initial-call",
      publicationPossible: false,
      proposal: {
        source: {
          kind: "mail",
          mailboxId,
          messageId: source.messageId,
          checksum: source.rawChecksum,
        },
        extraction: {
          status: "incomplete",
          reason: "Synthetic retained proposal",
        },
        products: [],
      },
    };
    expect(await recordMailAttempt(ctx.db, first.owner.id, request)).toEqual({
      kind: "admitted",
    });
    await recordMailAttempt(ctx.db, first.owner.id, {
      ...request,
      action: "exempt",
    });
    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...request,
        invocation: "transport-retry",
      }),
    ).toEqual({ kind: "admitted" });

    const preparation = preparePurchaseImportInput.parse({
      _runExecution: {
        runId: first.owner.id,
        operationId: "synthetic-refused-prepare",
        generation: request.generation,
        itemOperationIds: ["synthetic-budget-item"],
      },
      orders: [
        {
          stableOrderId: "synthetic-budget-order",
          itemOperationId: "synthetic-budget-item",
          vendorId: seller.shortcode,
          targetPurchaseId: wrongTarget.shortcode,
          source: {
            kind: "mail_message",
            externalKey: `gmail:${mailboxId}:${source.messageId}`,
            checksum: source.rawChecksum,
          },
          evidenceChecksum: source.rawChecksum,
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-BUDGET-1",
              orderedAt: "2026-01-02",
              merchant: seller.name,
              currency: "USD",
              printedGrandTotal: 12,
              lines: [
                { title: "Synthetic mug", amount: 12, lineKind: "principal" },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["synthetic-budget-line"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    });
    const decision: DecisionPort = async () => ({
      answers: {
        selection: {
          type: "choice",
          choice: "c0",
          confidence: 0.97,
          probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
        },
      },
    });
    const refusal = await preparePurchaseImport(
      ctx.db,
      preparation,
      first.pi,
      decision,
    ).then(
      () => {
        throw new Error("Expected synthetic target refusal");
      },
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({
      message:
        "The reviewed Purchase target has a different vendor or order identity.",
    });
    const outcome = mailWriterOutcome({
      stage: "prepare",
      result: cubbyToolResult({
        isError: true,
        content: [],
        _meta: { "cubby/error": describeToolError(refusal) },
      }),
    });
    expect(outcome).toBe("invalid");
    await recordMailAttempt(ctx.db, first.owner.id, {
      ...request,
      action: outcome,
    });

    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...request,
        identity: "repair",
      }),
    ).toEqual({ kind: "admitted" });
    const repaired = await preparePurchaseImport(
      ctx.db,
      {
        ...preparation,
        _runExecution: {
          ...preparation._runExecution,
          operationId: "synthetic-repaired-prepare",
        },
        orders: preparation.orders.map((item) => ({
          ...item,
          targetPurchaseId: target.shortcode,
        })),
      },
      first.pi,
      decision,
    );
    expect(repaired.orders).toMatchObject([
      {
        targetPurchaseId: target.shortcode,
        orderId: "SYN-BUDGET-1",
        lines: [{ amount: 12 }],
      },
    ]);

    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...request,
        identity: "repair",
        action: "pending",
      }),
    ).toEqual({ kind: "admitted" });
    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...request,
        identity: "repair",
      }),
    ).toEqual({ kind: "admitted" });
    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...request,
        identity: "changed",
      }),
    ).toEqual({ kind: "pending" });
    // The live owner's claim carries its own pending proposal for exact replay.
    expect(await claimMailImportWork(ctx.db, first.owner.id)).toMatchObject({
      recovery: { tool: "import_extracted_order", arguments: request.proposal },
    });
    await recordMailAttempt(ctx.db, first.owner.id, {
      ...request,
      identity: "repair",
      action: "complete",
    });
    const malformed = {
      ...request,
      identity: "malformed",
      invocation: "malformed-1",
      stage: "escalation" as const,
    };
    expect(await recordMailAttempt(ctx.db, first.owner.id, malformed)).toEqual({
      kind: "admitted",
    });
    await recordMailAttempt(ctx.db, first.owner.id, {
      ...malformed,
      action: "invalid",
    });
    // Recovery of the same rejected call is not a fresh malformed submission.
    expect(await recordMailAttempt(ctx.db, first.owner.id, malformed)).toEqual({
      kind: "admitted",
    });
    expect(
      await recordMailAttempt(ctx.db, first.owner.id, {
        ...malformed,
        invocation: "malformed-2",
      }),
    ).toEqual({ kind: "exhausted" });
    await recordMailAttempt(ctx.db, first.owner.id, {
      ...request,
      identity: "repair",
      action: "pending",
    });
    const successor = await admit(party, [source]);
    expect(await claim(successor.owner)).toEqual(evidence);
    const retry = {
      ...request,
      generation: `synthetic-generation:${successor.owner.id}`,
      identity: "repair",
      publicationPossible: true,
    };
    expect(await recordMailAttempt(ctx.db, successor.owner.id, retry)).toEqual({
      kind: "pending",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", retiredAt: null })
      .where(eq(run.id, first.owner.id));
    expect(await claimMailImportWork(ctx.db, successor.owner.id)).toMatchObject(
      {
        recovery: {
          tool: "import_extracted_order",
          arguments: request.proposal,
        },
      },
    );
    expect(
      await recordMailAttempt(ctx.db, successor.owner.id, {
        ...retry,
        identity: "changed",
      }),
    ).toEqual({ kind: "pending" });
    expect(await recordMailAttempt(ctx.db, successor.owner.id, retry)).toEqual({
      kind: "admitted",
    });
    expect(
      await recordMailAttempt(ctx.db, successor.owner.id, {
        ...retry,
        identity: "changed",
      }),
    ).toEqual({ kind: "pending" });
    await recordMailAttempt(ctx.db, successor.owner.id, {
      ...retry,
      action: "complete",
    });
    expect(
      await claimMailImportWork(ctx.db, successor.owner.id),
    ).not.toHaveProperty("recovery");
    expect(
      await recordMailAttempt(ctx.db, successor.owner.id, {
        ...request,
        generation: `synthetic-generation:${successor.owner.id}`,
        identity: "successor",
      }),
    ).toEqual({ kind: "exhausted" });
  });
  it("retains and releases standalone evidence holds for the reviewed checksum", async () => {
    const { party } = await world();
    const source = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-old-member-hold",
      receivedAt: new Date("2020-01-01T00:00:00Z"),
      checksum: "a".repeat(64),
    });
    const row = await emailOf(source);
    const { owner } = await admit(party, [source]);
    const disposition = {
      kind: "unresolved" as const,
      category: "member_decision" as const,
      reason: "Confirm whether this reward was a charged purchase.",
    };
    const request = {
      mailboxId,
      messageId: source.messageId,
      checksum: source.rawChecksum,
      disposition,
    };
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `email:${row.id}`,
        field: `outcome:${"b".repeat(64)}`,
        value: disposition,
      },
    ]);
    // A live Run holds the Email: the member's resolve waits for it.
    await expect(resolveMail(ctx.db, request, ctx.actor)).rejects.toMatchObject(
      { reason: "MAIL_SOURCE_HELD_BY_RUN" },
    );
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed" })
      .where(eq(run.id, owner.id));
    await resolveMail(ctx.db, request, ctx.actor);
    expect(
      (await loadEmailImportOutcomes(ctx.db, [row])).get(row.id),
    ).toMatchObject({
      outcome: "needs_member",
      category: disposition.category,
      reason: disposition.reason,
    });
    expect((await emailOf(source)).orderMailId).toBe(source.id);
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(expense)).toHaveLength(0);

    await settleMail(
      ctx.db,
      {
        mail: source,
        importRunId: null,
        status: "unsettled",
        detail: "The reviewed hold was withdrawn.",
      },
      ctx.actor,
    );
    expect(
      (await loadEmailImportOutcomes(ctx.db, [row])).get(row.id),
    ).toMatchObject({ outcome: "failed", category: null, reason: null });
  });

  it("does not resolve a completed source unresolved on exhaustion", async () => {
    const { party, retain } = await world();
    const source = await retain(
      "completed-attempt",
      "Synthetic order",
      "Synthetic retained original",
    );
    const { pi } = await admit(party, [source]);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, source.id));
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: source.messageId,
          checksum: source.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "unknown" as const,
            reason: "Synthetic attempt exhaustion",
          },
        },
        pi,
      ),
    ).rejects.toThrow("researching");
    expect(await emailOf(source)).toMatchObject({ status: "completed" });
  });

  it("links standalone lifecycle evidence without persisting an outcome hold", async () => {
    const { retain, order } = await world();
    const target = await order("SYNTHETIC-STANDALONE-LINK");
    const source = await retain(
      "synthetic-standalone-link",
      "Synthetic order follow-up",
      "A follow-up for SYNTHETIC-STANDALONE-LINK.",
    );
    const row = await emailOf(source);
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: source.messageId,
        checksum: source.rawChecksum,
        disposition: {
          kind: "linked",
          event: "other",
          purchaseIds: [target.shortcode],
        },
      },
      ctx.actor,
      undefined,
      recipient,
    );
    expect(
      (await loadEmailImportOutcomes(ctx.db, [row])).get(row.id),
    ).toMatchObject({ outcome: "linked", category: null });
    expect(await linkRows(source)).toMatchObject({
      email: { status: "completed" },
      links: [{ decision: "linked" }],
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.subject, `email:${row.id}`),
            eq(decision.slot, `outcome:${source.rawChecksum}`),
          ),
        ),
    ).toHaveLength(0);
  });

  // #4826: a superseded generation or fenced Run refuses the host attempt RPC
  // as a typed AppError. That refusal never passes through the rule
  // settlement's AppError handoff, so the claimed Email stays with the
  // coordinator and a fenced Run stops claiming instead of settling it.
  it("refuses a superseded or fenced attempt as a typed refusal without settling the claimed Email", async () => {
    const { party, order, retain } = await world();
    await order("SYN-FENCE-1");
    const source = await retain(
      "attempt-fence",
      "Synthetic order evidence",
      "Order SYN-FENCE-1 placed 2026-01-02. Synthetic mug USD 12.00. Total USD 12.00.",
    );
    const { owner } = await admit(party, [source]);
    const generation = `synthetic-generation:${owner.id}`;
    const setRun = (values: Partial<typeof run.$inferInsert>) =>
      getDb(ctx.db).update(run).set(values).where(eq(run.id, owner.id));
    await setRun({ dispatchEventId: generation });
    const claimed = z
      .object({ kind: z.literal("email"), evidenceVersion: z.string() })
      .parse(await claimMailImportWork(ctx.db, owner.id));
    const attempt = (
      overrides: Partial<Parameters<typeof recordMailAttempt>[2]>,
    ) =>
      recordMailAttempt(ctx.db, owner.id, {
        source: {
          mailboxId,
          messageId: source.messageId,
          checksum: source.rawChecksum,
          evidenceVersion: claimed.evidenceVersion,
        },
        generation,
        stage: "primary",
        action: "admit",
        identity: "synthetic-fence",
        invocation: "synthetic-fence-call",
        publicationPossible: false,
        ...overrides,
      });
    const refused = {
      code: "CONFLICT",
      reason: "RUN_CONTROL_REFUSED",
      message: "Mail attempt generation is no longer active",
    };
    await expect(
      attempt({ generation: "synthetic-superseded" }),
    ).rejects.toMatchObject(refused);
    expect((await emailOf(source)).status).toBe("researching");

    await setRun({ status: "needs_review" });
    await expect(attempt({})).rejects.toMatchObject(refused);
    expect(await claimMailImportWork(ctx.db, owner.id)).toEqual({
      kind: "none",
    });
    expect((await emailOf(source)).status).toBe("researching");
  });

  it("keeps primary and escalation budgets intact across pre-flight incomplete refs and AI Gateway outages, and releases non-pending receipts on requeue", async () => {
    const { party } = await world();
    const source = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-multiline-order",
      sender,
      subject: "Synthetic order confirmation",
      bodyText:
        "Order #SYN-900\n\nSynthetic record\n\nQty: 1\n\n$22.38 / ea\n\nEstimated taxes\nBased on 94100\n$1.83\n\nTotal\n$23.09",
      receivedAt: new Date(),
      checksum: "d".repeat(64),
    });
    const { owner } = await admit(party, [source]);
    async function claim(target: typeof owner) {
      const generation = `synthetic-generation:${target.id}`;
      await getDb(ctx.db)
        .update(run)
        .set({ dispatchEventId: generation })
        .where(eq(run.id, target.id));
      const result = await claimMailImportWork(ctx.db, target.id);
      const parsed = z.object({ evidenceVersion: z.string() }).parse(result);
      await insertOperation(getDb(ctx.db), {
        runId: runEntityId.parse(target.id),
        operationId: "synthetic-claim",
        kind: "claim_next_work",
        inputFingerprint: "synthetic",
        state: "completed",
        result,
      });
      return {
        generation,
        evidence: {
          mailboxId,
          messageId: source.messageId,
          checksum: source.rawChecksum,
          evidenceVersion: parsed.evidenceVersion,
        },
      };
    }
    const { generation, evidence } = await claim(owner);

    // 1. Pre-flight incomplete sourceReferences must release its reservation.
    const badRefsCall = {
      source: evidence,
      generation,
      stage: "primary" as const,
      action: "admit" as const,
      identity: "synthetic-bad-refs",
      invocation: "call-bad-refs",
      publicationPossible: true,
    };
    expect(await recordMailAttempt(ctx.db, owner.id, badRefsCall)).toEqual({
      kind: "admitted",
    });
    const incompleteAction = mailAttemptOutcome(EXTRACT_ORDER_TOOL, {
      isError: false,
      structuredOutput: {
        kind: "incomplete",
        reason: "Source references must quote the current retained Email.",
      },
    });
    expect(incompleteAction).toBe("refused");
    await recordMailAttempt(ctx.db, owner.id, {
      ...badRefsCall,
      action: incompleteAction,
    });

    // A previously invalid tool call gets a canonical proposal identity
    // on a newer Worker. The refusal must release just its old reservation.
    const malformed = {
      ...badRefsCall,
      identity: "before-upgrade",
      invocation: "before-upgrade",
      publicationPossible: false,
    };
    expect(await recordMailAttempt(ctx.db, owner.id, malformed)).toEqual({
      kind: "admitted",
    });
    await recordMailAttempt(ctx.db, owner.id, {
      ...malformed,
      action: "refused",
      identity: "normalized",
      publicationPossible: true,
    });

    // 2. An AI Gateway outage during prepare must settle as exempt (uncharged).
    const outageCall = {
      ...badRefsCall,
      identity: "synthetic-fixed-refs-outage",
      invocation: "call-outage",
    };
    expect(await recordMailAttempt(ctx.db, owner.id, outageCall)).toEqual({
      kind: "admitted",
    });
    const gatewayFailure = wrapAiGatewayError(
      new Error("Synthetic gateway outage"),
      {
        model: DECISION_MODEL,
        provider: "typesafe",
        route: "typesafe-byok",
        feature: "mail-attribution",
        operation: "mail-source-admission",
      },
    );
    const outageResult = cubbyToolResult({
      isError: true,
      content: [],
      _meta: { "cubby/error": describeToolError(gatewayFailure) },
    });
    const outageAction = mailAttemptOutcome(EXTRACT_ORDER_TOOL, {
      ...outageResult,
      structuredOutput: { kind: "operation_error", stage: "prepare" },
    });
    expect(outageAction).toBe("exempt");
    await recordMailAttempt(ctx.db, owner.id, {
      ...outageCall,
      action: outageAction,
    });

    // 3. Both primary slots remain intact, so two distinct real attempts fit.
    for (const [identity, invocation] of [
      ["call-real-1", "call-real-1"],
      ["synthetic-real-primary-2", "call-real-2"],
    ] as const) {
      expect(
        await recordMailAttempt(ctx.db, owner.id, {
          ...badRefsCall,
          publicationPossible: identity !== invocation,
          identity,
          invocation,
        }),
      ).toEqual({ kind: "admitted" });
      await recordMailAttempt(ctx.db, owner.id, {
        ...badRefsCall,
        identity,
        invocation,
        action: "invalid",
      });
    }
    // A late refusal under a different identity cannot refund an already
    // classified rejection, even when the old identity was the invocation id.
    await recordMailAttempt(ctx.db, owner.id, {
      ...malformed,
      invocation: "call-real-1",
      identity: "different",
      action: "refused",
    });
    expect(
      await recordMailAttempt(ctx.db, owner.id, {
        ...badRefsCall,
        identity: "synthetic-real-primary-3",
        invocation: "call-real-3",
      }),
    ).toEqual({ kind: "exhausted" });

    // 4. Escalation (budget = 1): a pre-flight incomplete call leaves the sole
    // escalation slot open for the repaired submission.
    const escBadRefs = {
      ...badRefsCall,
      stage: "escalation" as const,
      identity: "synthetic-esc-bad-refs",
      invocation: "call-esc-bad-refs",
    };
    expect(await recordMailAttempt(ctx.db, owner.id, escBadRefs)).toEqual({
      kind: "admitted",
    });
    await recordMailAttempt(ctx.db, owner.id, {
      ...escBadRefs,
      action: incompleteAction,
    });
    const escGood = {
      ...escBadRefs,
      identity: "synthetic-esc-good",
      invocation: "call-esc-good",
    };
    expect(await recordMailAttempt(ctx.db, owner.id, escGood)).toEqual({
      kind: "admitted",
    });
    await recordMailAttempt(ctx.db, owner.id, {
      ...escGood,
      action: "invalid",
    });

    // 5. Re-queuing the unsettled Email clears non-pending charged receipts so
    // a successor Run gets a fresh budget.
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, owner.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "unsettled" })
      .where(eq(emailTable.orderMailId, source.id));
    const requeued = await requeueRecentUnsettled(
      ctx.db,
      recoverMailTrackingInputSchema.parse({ dryRun: false, requeueDays: 14 }),
    );
    expect(requeued.applied).toBe(1);

    const successor = await admit(party, [source]);
    const second = await claim(successor.owner);
    expect(
      await recordMailAttempt(ctx.db, successor.owner.id, {
        ...badRefsCall,
        source: second.evidence,
        generation: second.generation,
        identity: "synthetic-after-requeue",
        invocation: "call-after-requeue",
      }),
    ).toEqual({ kind: "admitted" });

    // 6. A pending uncertain commit receipt must survive requeue intact.
    await recordMailAttempt(ctx.db, successor.owner.id, {
      ...badRefsCall,
      source: second.evidence,
      generation: second.generation,
      identity: "synthetic-after-requeue",
      invocation: "call-after-requeue",
      action: "pending",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, successor.owner.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "unsettled" })
      .where(eq(emailTable.orderMailId, source.id));
    await requeueRecentUnsettled(
      ctx.db,
      recoverMailTrackingInputSchema.parse({ dryRun: false, requeueDays: 14 }),
    );
    const third = await admit(party, [source]);
    const thirdClaim = await claim(third.owner);
    expect(
      await recordMailAttempt(ctx.db, third.owner.id, {
        ...badRefsCall,
        source: thirdClaim.evidence,
        generation: thirdClaim.generation,
        identity: "synthetic-changed-while-pending",
        invocation: "call-changed-while-pending",
      }),
    ).toEqual({ kind: "pending" });
  });

  it("sends reopened completed linked-only emails to extraction while preventing already-booked reimports from double-booking", async () => {
    const { party, order, retain, itemize } = await world();
    const existingOrder = await order("SYN-REOPEN-1");
    await itemize(existingOrder.id, "synthetic-initial-booking-SYN-REOPEN-1");

    // (a) A final-receipt delivery email previously linked-only (no accepted
    // SourceOrderObservation) in an ended discovery Run.
    const linkedOnlyReceipt = await retain(
      "reopen-linked-only",
      "Your order SYN-REOPEN-1 has been delivered",
      "Order #SYN-REOPEN-1 was delivered today. Final receipt total: $47.20.",
    );
    const { owner: discoveryRun, pi: discoveryPi } = await admit(party, [
      linkedOnlyReceipt,
    ]);
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: linkedOnlyReceipt.messageId,
        checksum: linkedOnlyReceipt.rawChecksum,
        disposition: {
          kind: "linked",
          event: "delivered",
          purchaseIds: [existingOrder.shortcode],
        },
      },
      discoveryPi,
      undefined,
      recipient,
    );
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, discoveryRun.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, linkedOnlyReceipt.id));

    // Member selects the completed linked-only email -> reopens into foreground
    // Run and reaches extraction (does NOT short-circuit in settleExistingLink).
    const [foregroundRun] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [linkedOnlyReceipt.id],
      expectedChecksums: [
        {
          orderMailId: linkedOnlyReceipt.id,
          checksum: linkedOnlyReceipt.rawChecksum,
        },
      ],
    });
    expect(foregroundRun).toBeDefined();
    expect(foregroundRun!.runId).not.toBe(discoveryRun.id);

    const claimResult = await claimMailImportWork(ctx.db, foregroundRun!.runId);
    expect(claimResult).toMatchObject({
      kind: "email",
      email: { messageId: linkedOnlyReceipt.messageId },
    });

    // (b1) An email that ALREADY has an accepted live SourceOrderObservation
    // from an ended discovery Run is NOT reopened by member selection.
    const alreadyBookedMail = await retain(
      "already-booked-mail",
      "Order confirmation SYN-REOPEN-1",
      "Thank you for your order #SYN-REOPEN-1. Total: $42.00.",
    );
    const { owner: bookedDiscoveryRun } = await admit(party, [
      alreadyBookedMail,
    ]);
    const bookedEmailRow = await emailOf(alreadyBookedMail);
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: party.id,
        emailId: bookedEmailRow.id,
        purchaseId: existingOrder.id,
        vendorId: existingOrder.vendorId,
        orderKey: "synthetic-booked-SYN-REOPEN-1",
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:${mailboxId}:${alreadyBookedMail.messageId}`,
        checksum: alreadyBookedMail.rawChecksum,
        contentFingerprint: alreadyBookedMail.rawChecksum,
        productBindings: [],
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            merchant: "Synthetic Shop",
            orderId: "SYN-REOPEN-1",
            orderedAt: "2026-06-08",
            printedGrandTotal: 42,
            currency: "USD",
            sourceEvent: "confirmation",
            lines: [
              {
                title: "Synthetic grocery item",
                amount: 42,
                quantity: 1,
                costType: "materials",
                lineKind: "principal",
              },
            ],
            payments: [{ amount: 42, tender: "card" }],
            shipments: [],
          },
        }),
      });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, bookedDiscoveryRun.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, alreadyBookedMail.id));

    await expect(
      startMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        messageIds: [alreadyBookedMail.id],
        expectedChecksums: [
          {
            orderMailId: alreadyBookedMail.id,
            checksum: alreadyBookedMail.rawChecksum,
          },
        ],
      }),
    ).rejects.toMatchObject({ reason: "MAIL_SOURCE_HELD_BY_RUN" });

    // (b2) A related "Final receipt for your order ..." email (classified as
    // "confirmation" by mail-import-rule.ts) reaches extraction when explicitly
    // member-selected via startMailImport, instead of skipping via linkByExactEvidence.
    const memberSelectedFinalReceipt = await retain(
      "related-final-receipt",
      "Final receipt for your order SYN-REOPEN-1",
      "Final receipt for your order #SYN-REOPEN-1. Final Total: $44.25.",
    );
    await updateEmailStateWhere(
      ctx.db,
      {
        classification: "related",
        classificationStage: "decision",
        classificationReason: "Synthetic related final receipt",
      },
      eq(emailTable.orderMailId, memberSelectedFinalReceipt.id),
    );
    const [finalReceiptRun] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [memberSelectedFinalReceipt.id],
      expectedChecksums: [
        {
          orderMailId: memberSelectedFinalReceipt.id,
          checksum: memberSelectedFinalReceipt.rawChecksum,
        },
      ],
    });
    expect(finalReceiptRun).toBeDefined();
    expect(
      await claimMailImportWork(ctx.db, finalReceiptRun!.runId),
    ).toMatchObject({
      kind: "email",
      email: { messageId: memberSelectedFinalReceipt.messageId },
    });

    // (b3) In a discovery Run, a related confirmation email for an already-imported
    // Purchase still settles via linkByExactEvidence without reaching extraction.
    const duplicateConfirmation = await retain(
      "related-duplicate-confirmation",
      "Order confirmation SYN-REOPEN-1",
      "Thank you for your order #SYN-REOPEN-1.",
    );
    await updateEmailStateWhere(
      ctx.db,
      {
        classification: "related",
        classificationStage: "decision",
        classificationReason: "Synthetic related confirmation",
      },
      eq(emailTable.orderMailId, duplicateConfirmation.id),
    );
    const { owner: confirmDiscoveryRun } = await admit(party, [
      duplicateConfirmation,
    ]);
    expect(await claimMailImportWork(ctx.db, confirmDiscoveryRun.id)).toEqual({
      kind: "none",
    });
  });
});
