import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  commitPurchaseImportOut,
  preparePurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as gmail from "~/domains/purchase-import/server/repo/gmail/provider";
import type { GmailMessage } from "~/domains/purchase-import/server/repo/gmail/types";
import { setHouseholdReceiptLookup } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import {
  previewImportUndo,
  undoImport,
} from "~/domains/purchase-import/server/repo/undo-import";
import { matchUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  DAY,
  ORDER,
  pageText,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import {
  email,
  entityExternalId,
  expense,
  importPreparedOrder,
  orderMail,
  sourceOrderObservation,
  purchase,
  run,
  shopOrder,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  executionFor,
  investigationCalls,
  investigationFixture,
  plainMailPart,
  receiptCandidate,
  receiptCommit,
  receiptPreparation,
  RECEIPT_TIME,
  syntheticAgent,
  syntheticGmail,
} from "./investigation.fixtures";

const SELLER = "Synthetic Alder Ceramics";
const DOMAIN = "alder-ceramics.example";
const MAILBOX = "synthetic-new-seller-mailbox";
const MESSAGE = "synthetic-new-seller-receipt";
const SHOP_ID = "official-synthetic-shop-id";
const SHOP_ORDER_ID = "official-synthetic-shop-record";
describe("verified new sellers in one-off receipt repair", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    runRow,
    actorRow,
    addMember,
    agentHost,
    connectMailbox,
    classifyReceipt,
    startInvestigation,
  } = investigationFixture(ctx);
  afterEach(() => vi.restoreAllMocks());

  async function start(
    options: {
      sellerDomain?: string;
      forwarded?: boolean;
      forwardedHtml?: boolean;
      unauthenticated?: boolean;
      noBuyer?: boolean;
      shared?: boolean;
      staleShopChecksum?: boolean;
      financialConflict?: boolean;
    } = {},
  ) {
    const home = await household();
    const member = await actorRow();
    const otherUser = testUserId("synthetic-shared-new-seller-mail-owner");
    const mailboxEmail = options.shared
      ? "synthetic-shared-seller@example.test"
      : member.email;
    const other = options.shared
      ? await addMember(otherUser, "Synthetic mailbox owner", mailboxEmail)
      : null;
    const mailboxOwner = other
      ? { userId: otherUser, ledgerPartyId: other.id }
      : { userId: ctx.actor.userId, ledgerPartyId: home.party.id };
    const shop = await mapShopOrder({
      id: "synthetic-shop-aggregator-record",
      source: "shopify",
      shopify_shop_id: SHOP_ID,
      shopify_order_id: SHOP_ORDER_ID,
      label: options.shared ? "Your Synthetic Order" : ORDER,
      order_number: ORDER,
      placed_at: RECEIPT_TIME,
      seller: { name: SELLER, domain: options.sellerDomain ?? DOMAIN },
      currency: "USD",
      totals: [
        { type: "total", amount: options.financialConflict ? 2400 : 2000 },
      ],
      line_items: [
        {
          item: {
            id: "gid://shopify/ProductVariant/401",
            title: "Pine mug",
            price: options.financialConflict ? 800 : 600,
          },
          quantity: { total: 2 },
        },
        {
          item: {
            id: "gid://shopify/ProductVariant/402",
            title: "Oak tray",
            price: 800,
          },
          quantity: { total: 1 },
        },
      ],
    });
    expect(shop.row.financialChecksum).toEqual(expect.any(String));
    const target = await insertWithShortcode(ctx.db, "shopOrder", {
      ...shop.row,
      ledgerPartyId: home.party.id,
      ...(options.staleShopChecksum && { financialChecksum: "0".repeat(64) }),
    });
    await connectMailbox(MAILBOX, mailboxOwner.userId);
    if (options.shared)
      await setHouseholdReceiptLookup(
        ctx.db,
        { mailboxId: MAILBOX, enabled: true },
        mailboxOwner,
      );
    const plainReceipt = plainMailPart(
      `${SELLER}\n${pageText().split("\nPayment method\n")[0]}`,
    );
    const original: GmailMessage = {
      id: MESSAGE,
      internalDate: String(Date.parse(RECEIPT_TIME)),
      payload: {
        ...(options.forwardedHtml
          ? {
              mimeType: "multipart/alternative",
              parts: [
                plainReceipt,
                {
                  mimeType: "text/html",
                  body: {
                    data: Buffer.from(
                      "<p>---------- Forwarded message ----------</p>",
                    ).toString("base64url"),
                  },
                },
              ],
            }
          : plainReceipt),
        headers: [
          { name: "From", value: `${SELLER} <orders@mail.${DOMAIN}>` },
          { name: "Subject", value: "Your synthetic receipt" },
          ...(options.noBuyer ? [] : [{ name: "To", value: mailboxEmail }]),
          ...(options.unauthenticated
            ? []
            : [
                {
                  name: "Authentication-Results",
                  value: `mx.google.com; dmarc=pass header.from=${DOMAIN}`,
                },
              ]),
          ...(options.forwarded
            ? [{ name: "X-Forwarded-To", value: member.email }]
            : []),
        ],
      },
    };
    const listMessages = vi.fn(async () => ({ messages: [original] }));
    const provider = syntheticGmail(
      listMessages,
      async () => original,
      mailboxEmail,
    );
    vi.spyOn(gmail, "gmailProviderForUser").mockResolvedValue(provider);
    const { runId } = await startInvestigation(
      home.party,
      {
        target: {
          entity: "shopOrder",
          id: parseShortcodeFor("shopOrder", target.shortcode),
        },
        intent: "find_purchase",
        mode: "repair",
      },
      member,
    );
    const { dispatchEventId: generation } = await runRow(runId);
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const investigate = investigationCalls(
      () => agentHost(runId),
      runId,
      generation!,
    );
    const search = await investigate(
      "run_read",
      "investigation_mail_search",
      { anchor: { kind: "order", value: ORDER } },
      "search-verified-seller",
    );
    expect(search.isError).not.toBe(true);
    const searchQuery = options.shared
      ? `"${ORDER}" {from:${DOMAIN}}`
      : `"${ORDER}"`;
    expect(listMessages).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.stringContaining(searchQuery) }),
    );
    expect(search.structuredContent).toMatchObject({
      candidates: [expect.objectContaining({ candidate: expect.any(String) })],
    });
    const {
      candidates: [{ candidate: receipt }],
    } = search.structuredContent as {
      candidates: [{ candidate: string }];
    };
    const acquire = (statusOnly = false) =>
      investigate("run", "investigation_mail_acquire", {
        candidate: receipt,
        importOrder: true,
        ...(statusOnly && { statusOnly }),
      });
    expect(await acquire()).toMatchObject({
      structuredContent: { status: "classification_pending" },
    });
    await classifyReceipt(provider, {
      ledgerPartyId: mailboxOwner.ledgerPartyId,
      mailboxId: MAILBOX,
      messageId: MESSAGE,
    });
    expect(await acquire(true)).toMatchObject({
      structuredContent: { status: "import_pending" },
    });
    const [child] = await q()
      .select()
      .from(run)
      .where(eq(run.parentRunId, parseEntityId("run", runId)));
    const [mail] = await q()
      .select()
      .from(email)
      .where(eq(email.mailboxId, MAILBOX));
    const host = agentHost(child!.id);
    const importCall = syntheticAgent(() => host);
    const execute = executionFor(child!.id, child!.dispatchEventId!);
    const prepare = () =>
      importCall("purchase_import", {
        action: "prepare",
        input: receiptPreparation(MAILBOX, MESSAGE, mail!.checksum, {
          stableOrderId: "verified-seller-order",
          itemOperationId: "verified-seller-item",
          candidate: receiptCandidate(SELLER),
        }),
        _runExecution: execute("prepare-verified-seller"),
      });
    const commit = (
      prepared: ReturnType<typeof preparePurchaseImportOut.parse>,
      operationId = "commit-verified-seller",
    ) =>
      importCall("purchase_import", {
        action: "commit",
        input: receiptCommit(prepared, "No exact synthetic Product."),
        _runExecution: execute(operationId),
      });
    const storedTarget = async () =>
      (
        await q().select().from(shopOrder).where(eq(shopOrder.id, target.id))
      )[0];
    return {
      home,
      mail: mail!,
      mailboxOwner,
      child: child!,
      acquire,
      host,
      prepare,
      commit,
      storedTarget,
    };
  }

  const sellers = () =>
    q().select().from(vendor).where(eq(vendor.name, SELLER));
  const purchases = () =>
    q().select().from(purchase).where(isNull(purchase.deletedAt));

  async function expectHeldSeller(
    s: Awaited<ReturnType<typeof start>>,
    operationId: string,
  ) {
    const claim = await s.host.claimNextWork({ operationId });
    expect(claim).toMatchObject({
      kind: "email",
      orderImportHold: expect.any(String),
    });
    expect((await s.prepare()).isError).toBe(true);
    expect(await sellers()).toEqual([]);
  }

  it.each([
    ["missing authentication", { unauthenticated: true }],
    ["a stale Shop financial checksum", { staleShopChecksum: true }],
    ["forwarded mail", { forwarded: true }],
    [
      "forwarded HTML in an otherwise complete plain receipt",
      { forwardedHtml: true },
    ],
    [
      "different Shop seller domain",
      { sellerDomain: "other-merchant.example" },
    ],
  ] as const)("holds a new seller with %s", async (_, options) => {
    const s = await start(options);
    await expectHeldSeller(s, "claim-unverified-seller");
    expect(await purchases()).toEqual([]);
  });

  it("holds a relabeled Shop seller whose stable ID belongs to an existing Vendor", async () => {
    const s = await start();
    await ensureExternalSources(ctx.db, ["shopify"]);
    await q().insert(entityExternalId).values({
      entityKind: "vendor",
      entityId: s.home.vendor.id,
      source: "shopify",
      kind: "shopify_shop_id",
      externalId: SHOP_ID,
    });
    await expectHeldSeller(s, "claim-existing-shop-seller");
    expect(await purchases()).toEqual([]);
  });

  it.each([
    "abandoned",
    "no buyer",
    "racing Vendor",
    "late Shop link conflict",
    "Shop and same-mail financial conflict",
  ] as const)(
    "keeps a prepared proposal from creating a seller when %s",
    async (scenario) => {
      const financialConflict =
        scenario === "Shop and same-mail financial conflict";
      const s = await start({
        noBuyer: scenario === "no buyer",
        financialConflict,
      });
      expect(
        await s.host.claimNextWork({ operationId: "claim-verified-seller" }),
      ).toMatchObject({
        kind: "email",
        receiptRepair: expect.stringContaining(SELLER),
      });
      const response = await s.prepare();
      expect(response.isError).not.toBe(true);
      const prepared = preparePurchaseImportOut.parse(
        response.structuredContent,
      );
      expect(
        await q()
          .select()
          .from(importPreparedOrder)
          .where(eq(importPreparedOrder.runId, s.child.id)),
      ).toMatchObject([{ vendorId: null, targetPurchaseId: null }]);
      expect(await sellers()).toEqual([]);
      expect(await purchases()).toEqual([]);
      expect(await s.storedTarget()).toMatchObject({
        vendorId: null,
        linkedPurchaseId: null,
      });
      if (scenario === "abandoned") return;
      const beforeAccounts = await q().select().from(vendorAccount);
      const beforeExpenses = await q().select().from(expense);
      const beforeObservations = await q()
        .select()
        .from(sourceOrderObservation);
      const racing =
        scenario === "racing Vendor"
          ? await insertWithShortcode(ctx.db, "vendor", {
              name: SELLER,
              website: `https://${DOMAIN}`,
            })
          : null;
      const otherPurchase =
        scenario === "late Shop link conflict"
          ? await insertWithShortcode(ctx.db, "purchase", {
              vendorId: s.home.vendor.id,
              orderId: "OTHER-2000",
              date: DAY,
            })
          : null;
      if (otherPurchase) {
        await ensureExternalSources(ctx.db, ["shopify"]);
        await q().insert(entityExternalId).values({
          entityKind: "purchase",
          entityId: otherPurchase.id,
          source: "shopify",
          kind: "platform_order_id",
          externalId: SHOP_ORDER_ID,
        });
      }
      const beforeAliases = await q().select().from(entityExternalId);
      const committed = await s.commit(prepared);
      const refusal = otherPurchase
        ? "The verified Shop order identifiers belong to a different Purchase."
        : financialConflict
          ? "The verified Shop order and Gmail receipt disagree"
          : null;
      const refusalContent = expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining(refusal ?? ""),
        }),
      ]);
      expect(committed).toMatchObject({
        isError: true,
        ...(refusal && { content: refusalContent }),
      });
      expect(await sellers()).toEqual(racing ? [racing] : []);
      expect(await q().select().from(vendorAccount)).toEqual(beforeAccounts);
      expect(await q().select().from(expense)).toEqual(beforeExpenses);
      expect(await q().select().from(sourceOrderObservation)).toEqual(
        beforeObservations,
      );
      expect(await q().select().from(entityExternalId)).toEqual(beforeAliases);
      expect(await purchases()).toEqual(otherPurchase ? [otherPurchase] : []);
      expect(await s.storedTarget()).toMatchObject({
        vendorId: null,
        linkedPurchaseId: null,
      });
    },
  );

  it.each([
    "undo",
    "shared Mail with Shop purchaser proof and undo",
    "edited Vendor",
    "edited account",
    "new dependent order",
  ] as const)("books through Pi and checks %s", async (scenario) => {
    const shared =
      scenario === "shared Mail with Shop purchaser proof and undo";
    const s = await start({ shared });
    const claim = await s.host.claimNextWork({
      operationId: "claim-book-seller",
    });
    expect(claim).toMatchObject({
      kind: "email",
      receiptRepair: expect.stringContaining(SELLER),
    });
    expect(claim).not.toHaveProperty("orderImportHold");
    const preparation = await s.prepare();
    expect(preparation.isError).not.toBe(true);
    const prepared = preparePurchaseImportOut.parse(
      preparation.structuredContent,
    );
    expect(await sellers()).toEqual([]);
    const response = await s.commit(prepared);
    expect(response.isError).not.toBe(true);
    const result = commitPurchaseImportOut.parse(response.structuredContent);
    expect(result.items).toMatchObject([{ outcome: "created" }]);
    const code = result.items[0]!.purchaseId!;
    const [created] = await sellers();
    const [booked] = await purchases();
    expect(created).toMatchObject({
      name: SELLER,
      website: `https://${DOMAIN}`,
      aliases: [],
    });
    expect(booked).toMatchObject({
      vendorId: created!.id,
      shortcode: code,
      vendorAccountId: expect.any(String),
    });
    expect(await s.storedTarget()).toMatchObject({
      vendorId: created!.id,
      linkedPurchaseId: booked!.id,
    });
    expect(
      await q()
        .select()
        .from(vendorAccount)
        .where(eq(vendorAccount.id, booked!.vendorAccountId!)),
    ).toMatchObject([{ ledgerPartyId: s.home.party.id }]);
    expect(
      await q()
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.emailId, s.mail.id)),
    ).toMatchObject([{ ledgerPartyId: s.home.party.id }]);
    const expectRetained = async () => {
      expect(
        await q()
          .select()
          .from(orderMail)
          .where(eq(orderMail.id, s.mail.orderMailId!)),
      ).toMatchObject([
        {
          ledgerPartyId: s.mailboxOwner.ledgerPartyId,
          rawChecksum: s.mail.checksum,
        },
      ]);
    };
    await expectRetained();
    expect((await s.acquire(true)).structuredContent).toMatchObject({
      status: "import_verified",
      purchaseId: code,
    });
    expect((await s.commit(prepared)).structuredContent).toEqual(
      response.structuredContent,
    );
    expect(
      (await s.commit(prepared, "duplicate-verified-seller")).isError,
    ).toBe(true);
    expect(await sellers()).toHaveLength(1);
    expect(await purchases()).toHaveLength(1);
    const preview = await previewImportUndo(
      ctx.db,
      ctx.actor,
      s.home.party.id,
      code,
    );
    expect(preview).toMatchObject({ lineCount: 2, totalMinor: "2000" });
    if (scenario === "edited Vendor")
      await q()
        .update(vendor)
        .set({ aliases: ["Later Synthetic Alias"] })
        .where(eq(vendor.id, created!.id));
    if (scenario === "edited account")
      await q()
        .update(vendorAccount)
        .set({ standingMailPurchaser: true })
        .where(eq(vendorAccount.id, booked!.vendorAccountId!));
    if (scenario === "new dependent order")
      await insertWithShortcode(ctx.db, "shopOrder", {
        source: "shopify",
        shopOrderId: "another-dependent-order",
        displayName: "TEST-1120",
        ledgerPartyId: s.home.party.id,
        vendorId: created!.id,
        rawPayload: { order_number: "TEST-1120" },
      });
    const undo = () =>
      undoImport(ctx.db, ctx.actor, s.home.party.id, {
        purchaseId: code,
        operationId: preview!.operationId,
        runId: preview!.runId,
      });
    const stale = !shared && scenario !== "undo";
    expect(
      await previewImportUndo(ctx.db, ctx.actor, s.home.party.id, code),
    ).toEqual(stale ? null : preview);
    const undone = await undo().catch((error: Error) => ({
      message: error.message,
    }));
    const changed = {
      message: expect.stringContaining("This import has changed"),
    };
    expect(undone).toEqual(stale ? changed : { removed: 2 });
    expect(await purchases()).toHaveLength(stale ? 1 : 0);
    if (stale) return;
    expect(await sellers()).toMatchObject([
      { id: created!.id, deletedAt: expect.any(Date) },
    ]);
    expect(
      await q()
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.vendorId, created!.id),
            isNull(vendorAccount.deletedAt),
          ),
        ),
    ).toEqual([]);
    expect(await s.storedTarget()).toMatchObject({
      vendorId: null,
      linkedPurchaseId: null,
    });
    await expectRetained();
    expect(
      await q().select().from(email).where(eq(email.id, s.mail.id)),
    ).toMatchObject([
      {
        status: "unsettled",
        checksum: s.mail.checksum,
        ledgerPartyId: s.mailboxOwner.ledgerPartyId,
      },
    ]);
    expect((await s.commit(prepared, "commit-after-undo")).isError).toBe(true);
    const replacement = await insertWithShortcode(ctx.db, "vendor", {
      name: SELLER,
      website: `https://${DOMAIN}`,
    });
    const unrelated = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Birch Studio",
      website: `https://${DOMAIN}`,
    });
    const hold = (vendorId: typeof replacement.id, orderId: string) =>
      matchUndoneOrder(ctx.db, {
        ledgerPartyId: s.home.party.id,
        vendorIds: [vendorId],
        candidate: { orderId },
        booking: { totalMinor: 2000n, date: DAY },
        hasMemberTarget: false,
        linkedPurchaseId: null,
      });
    expect(replacement.id).not.toBe(created!.id);
    expect(await hold(replacement.id, ORDER)).toBe("undone");
    expect(await hold(replacement.id, "TEST-1002")).toBeNull();
    expect(await hold(unrelated.id, ORDER)).toBeNull();
  });
});
