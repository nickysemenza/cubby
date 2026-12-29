import { systemActor } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type ProductId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { repairReceiptResult } from "@cubby/schemas/purchase-agent-services";
import {
  isBrowserReviewHeld,
  importWriterInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, eq, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { memberChosenCharge } from "~/domains/email/server/repo/email-purchase-decision";
import { readEmailPurchaseLinks } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { publishSourceOrderReconciliation } from "~/domains/purchase-import/server/repo/reconciliation-publication";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  product,
  purchase,
  runOperation,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  sourceOrderObservation,
  vendor as vendorTable,
  email,
  orderMail,
  orderMailEvent,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { offeredMails } from "../repo/order-mail";
import { orderMemoryKey } from "../repo/order-memory";
import { readRepairReceipt, repairReceiptSource } from "../repo/repair-receipt";
import { loadRepairRun } from "./browser-command-lifecycle";
import { loadPurchaseRepairContext } from "./browser-repair";
import {
  type BankStatus,
  claim,
  type Claim,
  DAY,
  type Household,
  itemizePurchaseFixture,
  type MailShape,
  ORDER,
  pageText,
  readingOf,
  receiptMailFixture,
  UNLINKED,
  YES,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const {
    setRepairWritesSwitch,
    q,
    household,
    bankPurchase,
    repairRun,
    stateOf,
    evidence,
    lines,
    ITEMS,
    undo,
    reconcileObservation,
    applied,
    emptyPurchase,
    refusal,
  } = itemizePurchaseFixture(ctx);

  describe("from its receipt mail", () => {
    const { receive } = receiptMailFixture(ctx);

    const mailState = async () => ({
      emails: (
        await q().execute<{ row: unknown }>(
          sql`SELECT to_jsonb(t) - '{updatedAt,projectionComputedAt}'::text[] AS row FROM "Email" t ORDER BY t.id`,
        )
      ).rows,
      links: (
        await q().execute<{ row: unknown }>(
          sql`SELECT to_jsonb(t) - '{id,updatedAt}'::text[] AS row FROM "EmailPurchaseLink" t ORDER BY t."emailId", t.kind, t."eventId"`,
        )
      ).rows,
      imported: await q()
        .select()
        .from(sourceOrderObservation)
        .where(
          sql`jsonb_array_length(${sourceOrderObservation.extraction}->'candidate'->'lines') = 0`,
        ),
    });

    it.each([
      ["without an order number", undefined],
      ["with an order number", ORDER],
    ])(
      "itemizes a purchase %s, replays, and undoes it exactly",
      async (_shape, orderId) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        const mail = await receive(home, target);
        const { itemize, reads } = await repairRun(home, target);
        const before = await stateOf(target.id);

        const receipt = applied(await itemize(mail.cite));
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect(reads).toHaveLength(1);
        expect(
          await q()
            .select({
              kind: sourceOrderObservation.sourceKind,
              emailId: sourceOrderObservation.emailId,
              checksum: sourceOrderObservation.checksum,
              route: sourceOrderObservation.route,
            })
            .from(sourceOrderObservation),
        ).toEqual([
          {
            kind: "mail_message",
            emailId: mail.emailId,
            checksum: mail.rawChecksum,
            route: null,
          },
        ]);
        const after = await evidence();
        expect(applied(await itemize(mail.cite))).toMatchObject({
          replayed: true,
          receiptRef: receipt.receiptRef,
        });
        expect(await evidence()).toEqual(after);

        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
        const undone = await evidence();
        await reconcileObservation();
        expect(await stateOf(target.id)).toEqual(before);
        expect(undone.observations).toBe(1);
      },
    );

    /** What the mail's own import reads and settles before any repair Run. */
    const importMail = async (
      home: Household,
      target: Parameters<typeof repairRun>[1],
      mail: { emailId: EmailId; rawChecksum: string },
      items: { title: string; amount: number; lineKind?: "shipping" }[],
      /** The Product the import linked its first item to. */
      productId?: ProductId,
    ) => {
      const { run: active } = await repairRun(home, target);
      const [stored] = await appendOrderEvidence(ctx.db, [
        {
          orderKey: sourceOrderKey({
            vendorId: home.vendor.id,
            orderId: ORDER,
          }),
          emailId: mail.emailId,
          input: importWriterInput.parse({
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
            vendorAccountId: null,
            runId: active.id,
            source: {
              kind: "mail_message",
              externalKey: "gmail:synthetic-mailbox:synthetic-a",
              checksum: mail.rawChecksum,
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: ORDER,
                orderedAt: `${DAY}T12:00:00Z`,
                merchant: home.vendor.name,
                currency: "USD",
                printedGrandTotal: 20,
                lines: items.map((item) => ({
                  quantity: 1,
                  brand: null,
                  model: null,
                  costType: "services",
                  lineKind: "principal",
                  ...item,
                })),
                payments: [{ amount: 20, tender: "card" }],
              },
            },
            ...(productId && {
              productResolutions: [
                { kind: "existing", lineIndex: 0, productId },
              ],
            }),
            primaryDocumentImageId: null,
            screenshotImageId: null,
          }),
        },
      ]);
      const [binding] = stored!.productBindings;
      if (productId)
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            kind: "set",
            subject: `purchaseEvent:order:vendor:${home.vendor.id}:${ORDER}`,
            slot: `line:${binding!.stableLineId}`,
            field: `line:${binding!.stableLineId}`,
            value: { kind: "existing", productId },
            actorKind: "agent",
          });
      const outcome = await reconcileObservation();
      await reconcileEmail(ctx.db, mail.emailId);
      return { observationId: stored!.id, runId: active.id, outcome };
    };

    it("undoes exactly beside what the mail's own import stored", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const mail = await receive(home, target, { linked: false });
      // The import read the total and no items.
      await importMail(home, target, mail, []);
      const all = async () => ({
        ...(await stateOf(target.id)),
        ...(await mailState()),
      });
      const before = await all();
      expect(before).toMatchObject({
        links: [{}],
        imported: [{ purchaseId: target.id }],
      });

      const { itemize } = await repairRun(home, target);
      const receipt = applied(await itemize(mail.cite));
      expect(await lines(target.id)).toMatchObject(ITEMS);
      await undo(target.id, receipt.receiptRef);
      expect(await all()).toEqual(before);
    });

    describe("beside the mail's own earlier observation", () => {
      const observed = async (stored: {
        number: string | null;
        retired: boolean;
        otherMember?: boolean;
        noMember?: boolean;
        /** Which purchase it is on, if not this one. */
        on?: "none" | "another";
      }) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const mail = await receive(home, target, {
          linked: Boolean(stored.otherMember) || stored.number === null,
        });
        const { observationId } = await importMail(home, target, mail, []);
        const retired = await insert(ctx.db, "vendor", {
          name: "Synthetic store, retired",
          deletedAt: new Date(),
        });
        const other = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Other synthetic member",
        });
        const vendorId = stored.retired ? retired.id : home.vendor.id;
        const purchaseId =
          stored.on === "another"
            ? (await bankPurchase(home, { orderId: "TEST-2002" })).id
            : null;
        await q()
          .update(sourceOrderObservation)
          .set({
            vendorId,
            orderKey: sourceOrderKey({ vendorId, orderId: stored.number }),
            ledgerPartyId: stored.noMember
              ? null
              : stored.otherMember
                ? other.id
                : home.party.id,
            ...(stored.on && { purchaseId }),
          })
          .where(eq(sourceOrderObservation.id, observationId));
        await reconcileEmail(ctx.db, mail.emailId);
        const { itemize } = await repairRun(home, target);
        return { target, itemize: () => itemize(mail.cite) };
      };

      it.each([
        ["in other letters", { number: ORDER.toLowerCase(), retired: false }],
        ["at a Vendor since merged away", { number: ORDER, retired: true }],
        ["left out", { number: null, retired: false }],
        [
          "left out, on no purchase",
          { number: null, retired: false, on: "none" as const },
        ],
      ])("itemizes the same order number %s", async (_what, stored) => {
        const { target, itemize } = await observed(stored);
        const before = await stateOf(target.id);
        const receipt = applied(await itemize());
        expect(await lines(target.id)).toMatchObject(ITEMS);
        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
      });

      it.each([
        [
          "another member's observation in other letters",
          { number: ORDER.toLowerCase(), retired: false, otherMember: true },
        ],
        [
          "another member's observation at the retired Vendor",
          { number: ORDER, retired: true, otherMember: true },
        ],
        [
          "another order number at the retired Vendor",
          { number: "TEST-2002", retired: true },
        ],
        [
          "no order number on another purchase",
          { number: null, retired: false, on: "another" as const },
        ],
        [
          "no order number of another member",
          { number: null, retired: false, otherMember: true },
        ],
        [
          "no order number and no member",
          { number: null, retired: false, noMember: true },
        ],
      ])("refuses %s", async (_what, stored) => {
        const { itemize } = await observed(stored);
        expect(await refusal(itemize)).toBe(
          "on" in stored ? "unclear_evidence" : "account_conflict",
        );
      });
    });

    describe("when the import named the purchase of the order itself", () => {
      const reviews = async () =>
        (
          await q()
            .select()
            .from(decision)
            .where(eq(decision.field, "importReview"))
        ).map(({ id: _id, ...row }) => row);
      /** The import's own reading, held for a member's review. */
      const held = async (
        options: Parameters<typeof bankPurchase>[1],
        productId?: ProductId,
        items: Parameters<typeof importMail>[3] = [
          { title: "Pine mug", amount: 12 },
          { title: "Oak tray", amount: 8 },
        ],
        text = pageText(),
      ) => {
        const home = await household();
        const target = await bankPurchase(home, options);
        const mail = await receive(home, target, { linked: false, text });
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            kind: "set",
            subject: `order:vendor:${home.vendor.id}:${ORDER}`,
            slot: "purchaseId",
            field: "purchaseId",
            value: target.id,
            actorKind: "agent",
          });
        const read = await importMail(home, target, mail, items, productId);
        expect(read.outcome).toMatchObject([{ result: { kind: "conflict" } }]);
        await publishSourceOrderReconciliation(
          ctx.db,
          { ...read, purchaseId: target.id },
          ctx.actor,
        );
        expect(await reviews()).toMatchObject([
          { value: { status: "pending" } },
        ]);
        return { home, target, mail };
      };

      it.each([
        ["an item it left unlinked", false],
        ["an item it linked to a Product", true],
      ])(
        "itemizes the one placeholder with %s, closes that review, and undoes all of it",
        async (_item, linked) => {
          const mug = await insert(ctx.db, "product", {
            name: "Synthetic mug",
          });
          const { home, target, mail } = await held(
            { orderId: ORDER },
            linked ? mug.id : undefined,
          );
          const all = async () => ({
            ...(await stateOf(target.id)),
            ...(await mailState()),
            reviews: await reviews(),
            products: await q().select().from(product),
            imported: await q()
              .select()
              .from(sourceOrderObservation)
              .where(eq(sourceOrderObservation.purchaseId, target.id)),
          });
          const before = await all();
          expect(before.imported).toHaveLength(1);
          const { itemize } = await repairRun(home, target);

          const receipt = applied(await itemize(mail.cite));
          expect(await lines(target.id)).toMatchObject(ITEMS);
          expect(await reviews()).toEqual([]);
          expect(
            await q()
              .select({ name: expense.name, productId: expense.productId })
              .from(expense)
              .where(
                and(eq(expense.purchaseId, target.id), notDeleted(expense)),
              )
              .orderBy(asc(expense.name)),
          ).toEqual([
            { name: "Oak tray", productId: null },
            { name: "Pine mug", productId: linked ? mug.id : null },
          ]);

          await undo(target.id, receipt.receiptRef);
          expect(await all()).toEqual(before);
        },
      );

      const productsOf = async (purchaseId: PurchaseId) =>
        (
          await q()
            .select({ productId: expense.productId })
            .from(expense)
            .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
        ).flatMap(({ productId }) => productId ?? []);
      it.each([
        ["merged", 1],
        ["deleted", 0],
      ])("follows a linked Product that was %s", async (change, kept) => {
        const mug = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const other = await insert(ctx.db, "product", {
          name: "Synthetic cup",
        });
        const { home, target, mail } = await held({ orderId: ORDER }, mug.id);
        const code = parseShortcodeFor("product", mug.shortcode);
        await (change === "merged"
          ? mergeProducts(
              ctx.db,
              {
                keepId: parseShortcodeFor("product", other.shortcode),
                mergeIds: [code],
              },
              ctx.actor,
            )
          : q()
              .update(product)
              .set({ deletedAt: new Date() })
              .where(eq(product.id, mug.id)));
        const { itemize } = await repairRun(home, target);
        applied(await itemize(mail.cite));
        expect(await productsOf(target.id)).toEqual(kept ? [other.id] : []);
      });

      const ONE = pageText().replace(
        "Qty: 2\n$12.00\nOak tray\nQty: 1\n$8.00",
        "$20.00",
      );
      const TWO = ONE.replace("$20.00", "$20.00\nOak tray\n$0.00");
      const SHIPPED = pageText().replace(
        "Qty: 2\n$12.00\nOak tray\nQty: 1\n$8.00",
        "$10.00\nShipping $10.00",
      );
      const shipping = {
        title: "Shipping",
        amount: 10,
        lineKind: "shipping",
      } as const;
      it.each<[string, number, Parameters<typeof importMail>[3], string]>([
        ["one item worded its own way", 1, [{ title: "Mug", amount: 20 }], ONE],
        [
          "one item and a charge of its price",
          1,
          [{ title: "Mug", amount: 10 }, shipping],
          SHIPPED,
        ],
        [
          "one item at another price",
          0,
          [{ title: "Mug", amount: 20 }],
          SHIPPED,
        ],
        [
          "two items",
          0,
          [
            { title: "Mug", amount: 20 },
            { title: "Gift note", amount: 0 },
          ],
          ONE,
        ],
        ["one item for the page's two", 0, [{ title: "Mug", amount: 20 }], TWO],
      ])(
        "answers whether to keep the Product the import gave %s: %i",
        async (_what, kept, items, text) => {
          const mug = await insert(ctx.db, "product", {
            name: "Synthetic mug",
          });
          const { home, target, mail } = await held(
            { orderId: ORDER },
            mug.id,
            items,
            text,
          );
          const own = claim.lines[0]!;
          const order: Claim = {
            ...claim,
            subtotal: null,
            lines:
              text === TWO
                ? [
                    { ...own, amount: 20, quantity: null, unitPrice: null },
                    {
                      ...claim.lines[1]!,
                      amount: 0,
                      quantity: null,
                      unitPrice: null,
                    },
                  ]
                : [
                    {
                      ...own,
                      amount: text === SHIPPED ? 10 : 20,
                      quantity: null,
                      unitPrice: null,
                    },
                  ],
            charges:
              text === SHIPPED
                ? [{ kind: "shipping", label: "Shipping", amount: 10 }]
                : [],
          };
          const all = async () => ({
            ...(await stateOf(target.id)),
            ...(await mailState()),
            reviews: await reviews(),
            products: await q().select().from(product),
          });
          const before = await all();
          const { itemize } = await repairRun(home, target, {
            reading: claimAsExtraction(order),
          });
          const receipt = applied(await itemize({ ...mail.cite, order }));
          expect(await productsOf(target.id)).toEqual(kept ? [mug.id] : []);
          await undo(target.id, receipt.receiptRef);
          expect(await all()).toEqual(before);
        },
      );

      it.each([
        ["another", "Cedar lamp", 0],
        ["the same", "Pine mug", 1],
      ])(
        "goes by the name alone where the import found no order number: %s",
        async (_what, title, kept) => {
          const own = await insert(ctx.db, "product", { name: title });
          const { home, target, mail } = await held(
            { orderId: ORDER },
            own.id,
            [{ title, amount: 20 }],
            ONE,
          );
          const vendorId = home.vendor.id;
          await q()
            .update(sourceOrderObservation)
            .set({ orderKey: sourceOrderKey({ vendorId, orderId: null }) });
          await reconcileEmail(ctx.db, mail.emailId);
          const order: Claim = {
            ...claim,
            subtotal: null,
            lines: [
              {
                ...claim.lines[0]!,
                amount: 20,
                quantity: null,
                unitPrice: null,
              },
            ],
          };
          const { itemize } = await repairRun(home, target, {
            reading: claimAsExtraction(order),
          });
          applied(await itemize({ ...mail.cite, order }));
          expect(await productsOf(target.id)).toEqual(kept ? [own.id] : []);
        },
      );

      it("keeps no Product of two items with one title and amount", async () => {
        const mug = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const twin = { title: "Pine mug", amount: 10 };
        const { home, target, mail } = await held(
          { orderId: ORDER },
          mug.id,
          [twin, twin],
          pageText()
            .replace("$12.00", "$10.00")
            .replace("Oak tray", "Pine mug")
            .replace("$8.00", "$10.00"),
        );
        const order = {
          ...claim,
          lines: claim.lines.map((line) => ({ ...line, ...twin })),
        };
        const { itemize } = await repairRun(home, target, {
          reading: { lines: claimAsExtraction(order).lines },
        });
        applied(await itemize({ ...mail.cite, order }));
        expect(await lines(target.id)).toHaveLength(2);
        expect(await productsOf(target.id)).toEqual([]);
      });

      it("closes that review together with an undo's hold, and undo brings both back", async () => {
        const { home, target, mail } = await held({ orderId: ORDER });
        const first = await repairRun(home, target);
        await undo(
          target.id,
          applied(await first.itemize(mail.cite)).receiptRef,
        );
        const readings = () =>
          q()
            .select()
            .from(sourceOrderObservation)
            .orderBy(
              asc(sourceOrderObservation.createdAt),
              asc(sourceOrderObservation.id),
            );
        const isHeld = async () =>
          (await readings()).map((row) => isBrowserReviewHeld(row.extraction));
        const all = async () => ({
          ...(await stateOf(target.id)),
          ...(await mailState()),
          reviews: await reviews(),
        });
        const before = await all();
        const stored = await readings();
        expect(before.reviews).toHaveLength(1);
        expect(await isHeld()).toEqual([false, true]);

        // The same mail read in another order is a reading of its own.
        const order = { ...claim, lines: claim.lines.toReversed() };
        const { itemize } = await repairRun(home, target, {
          reading: { lines: claimAsExtraction(order).lines },
        });
        const receipt = applied(
          await itemize({ ...mail.cite, order, requestKey: "second" }),
        );
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect(await reviews()).toEqual([]);
        expect(await isHeld()).toEqual([false, false, false]);

        await undo(target.id, receipt.receiptRef);
        expect(await all()).toEqual(before);
        expect((await readings()).slice(0, 2)).toEqual(stored);
      });

      it("keeps a review of another source open", async () => {
        const { home, target, mail } = await held({ orderId: ORDER });
        const [review] = await reviews();
        const other = {
          ...review!,
          slot: `work:import-review:${crypto.randomUUID()}`,
          value: jsonSnapshot.parse(
            JSON.parse(
              JSON.stringify(review!.value).replaceAll(
                "synthetic-mailbox:synthetic-a",
                "synthetic-mailbox:synthetic-b",
              ),
            ),
          ),
        };
        await q().insert(decision).values(other);
        const { itemize } = await repairRun(home, target);
        applied(await itemize(mail.cite));
        expect(await reviews()).toEqual([other]);
      });

      it("itemizes one without a number, and undoes it", async () => {
        const { home, target, mail } = await held({});
        const before = [await stateOf(target.id), await reviews()];
        const { itemize } = await repairRun(home, target);
        const receipt = applied(await itemize(mail.cite));
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect(await reviews()).toEqual([]);
        await undo(target.id, receipt.receiptRef);
        expect([await stateOf(target.id), await reviews()]).toEqual(before);
      });

      it.each<[string, Parameters<typeof bankPurchase>[1]]>([
        ["has another order's number", { orderId: "TEST-1002" }],
        ["is paid by a pending charge", { orderId: ORDER, status: "pending" }],
      ])("still refuses when the purchase %s", async (_what, options) => {
        const { home, target, mail } = await held(options);
        const before = await evidence();
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe(
          options?.status ? "needs_member" : "wrong_target",
        );
        expect(await evidence()).toEqual(before);
      });

      it("itemizes from a receipt that prints no payment, and undoes it", async () => {
        const [text] = pageText().split("\nPayment method");
        const { home, target, mail } = await held(
          { orderId: ORDER },
          undefined,
          undefined,
          text,
        );
        const before = [await stateOf(target.id), await reviews()];
        const order = { ...claim, payments: [] };
        const { itemize } = await repairRun(home, target, {
          reading: claimAsExtraction(order),
        });
        const receipt = applied(await itemize({ ...mail.cite, order }));
        expect(await lines(target.id)).toMatchObject(ITEMS);
        await undo(target.id, receipt.receiptRef);
        expect([await stateOf(target.id), await reviews()]).toEqual(before);
      });

      it("settles one without a number once a member sets it, and closes the review", async () => {
        const { home, target, mail } = await held({});
        // An earlier mail of the same order that still waits.
        await receive(home, target, {
          mark: "b",
          linked: false,
          stored: { status: "unsettled" },
        });
        await updatePurchase(
          ctx.db,
          parseShortcodeFor("purchase", target.shortcode),
          { orderId: ORDER },
          ctx.actor,
        );
        const before = [await stateOf(target.id), await reviews()];
        const { itemize } = await repairRun(home, target);
        const receipt = applied(await itemize(mail.cite));
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect(await reviews()).toEqual([]);
        await undo(target.id, receipt.receiptRef);
        expect([await stateOf(target.id), await reviews()]).toEqual(before);
      });
    });

    const [visa] = claim.payments;
    it.each<[string, string, string, string | null]>([
      ["applied", "an item's masked number", "Item no. XXXXXX1357", "4242"],
      ["applied", "a masked member number", "Miles number *****7777", "4242"],
      ["account_conflict", "a second card", "Mastercard ****1357", "4242"],
      [
        "account_conflict",
        "a masked number that one reader takes for the card",
        "Item no. XXXXXX1357",
        "1357",
      ],
      [
        "account_conflict",
        "a masked number, and one reader gives no card",
        "Item no. XXXXXX1357",
        null,
      ],
    ])(
      "answers %s for a receipt that also prints %s",
      async (answer, _what, row, cardLastFour) => {
        const home = await household();
        await insert(ctx.db, "financialAccount", {
          name: "Other synthetic card",
          identity: { kind: "cash" },
          ledgerPartyId: home.party.id,
          cardNumbers: [
            {
              last4: "7777",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        });
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          ...UNLINKED,
          text: pageText().replace("Grand total", `${row}\nGrand total`),
        });
        const { itemize } = await repairRun(home, target, {
          reading: { payments: [{ ...visa!, label: "Visa", cardLastFour }] },
        });
        const result = await itemize(mail.cite).catch((error) => error);
        expect(result.status === "applied" ? "applied" : result.reason).toBe(
          answer,
        );
      },
    );

    it.each(["Pine mug @@size@@", "Pine mug {size}", "{{ item_name }}"])(
      "refuses a template code in an item's name: %s",
      async (title) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          text: pageText().replace("Pine mug", title),
        });
        const { itemize } = await repairRun(home, target);
        const order = {
          ...claim,
          lines: [{ ...claim.lines[0]!, title }, claim.lines[1]!],
        };
        expect(await refusal(() => itemize({ ...mail.cite, order }))).toBe(
          "unclear_evidence",
        );
      },
    );

    const SALE = pageText()
      .replace("Qty: 2\n$12.00", "2 7.50 12.00\n20% off Purchase (3.00)")
      .replace("Grand total", "Subtotal $20.00\nGrand total");
    const [mug, tray] = claim.lines;
    const discount = {
      kind: "discount" as const,
      label: "20% off Purchase",
      amount: -3,
    };
    it.each([
      ["beside the discounted amount", {}],
      [
        "when the second reader names the discount too",
        { charges: [discount] },
      ],
    ])("books a receipt with a list price %s", async (_what, other) => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, { text: SALE });
      const order = {
        ...claim,
        subtotal: 20,
        lines: [{ ...mug!, unitPrice: 7.5 }, tray!],
      };
      const reading = claimAsExtraction(order);
      const { itemize } = await repairRun(home, target, {
        // As a reader gives it, with the list price.
        reading: {
          ...reading,
          lines: reading.lines.map((line, at) => ({
            ...line,
            unitPrice: order.lines[at]!.unitPrice,
          })),
          ...other,
        },
      });
      applied(await itemize({ ...mail.cite, order }));
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });

    it("takes a recorded invoice number the reader leaves out, and only that", async () => {
      const home = await household();
      const text = pageText().replace("Order #", "Invoice #");
      const known = await bankPurchase(home, { orderId: ORDER });
      const mail = await receive(home, known, { text });
      const reading = { orderId: null };
      const { itemize } = await repairRun(home, known, { reading });
      applied(await itemize(mail.cite));

      const unknown = await bankPurchase(home, { date: "2026-02-04" });
      const other = await receive(home, unknown, {
        text,
        mark: "b",
        receivedAt: new Date("2026-02-04T20:00:00Z"),
      });
      const run = await repairRun(home, unknown, { reading });
      expect(await refusal(() => run.itemize(other.cite))).toBe(
        "unclear_evidence",
      );
    });

    const NO_NUMBER = ["Order number is missing"];
    /** The order's mail with these lines in place of its order number. */
    const numbered = (...own: string[]) => ({
      text: pageText().replace(`Order # ${ORDER}`, own.join("\n")),
    });
    it.each<
      [
        string,
        string,
        MailShape,
        {
          warnings?: string[];
          orderId?: string | null;
          status?: BankStatus;
        }?,
      ]
    >([
      ["applied", "its label and number", numbered(`Invoice # ${ORDER}`)],
      [
        "applied",
        "its number under the label",
        numbered("Your receipt number:", ORDER),
      ],
      [
        "applied",
        "one doubt more that is not about the payment",
        numbered(`Invoice # ${ORDER}`),
        { warnings: ["Order number is missing and an item is cut off"] },
      ],
      [
        "unclear_evidence",
        "another doubt",
        numbered(`Invoice # ${ORDER}`),
        { warnings: [...NO_NUMBER, "Order pending"] },
      ],
      [
        "applied",
        "its number, and other digits only under headings",
        numbered(
          `Order ID: ${ORDER}`,
          "Order confirmation",
          "2026-02-03",
          "Receipt",
          "4242",
          "Document:",
          "123456789012",
        ),
      ],
      [
        "claim_mismatch",
        "only a longer number",
        numbered(`Invoice # ${ORDER}-2`),
      ],
      [
        "unclear_evidence",
        "a number the purchase lacks",
        numbered(`Invoice # ${ORDER}`),
        { orderId: null },
      ],
      [
        "applied",
        "an estimated total the bank charged",
        numbered(`Invoice # ${ORDER}`),
        { warnings: [...NO_NUMBER, "Estimated Total"] },
      ],
      [
        "needs_member",
        "an estimated total still pending",
        numbered(`Invoice # ${ORDER}`),
        { warnings: [...NO_NUMBER, "Estimated Total"], status: "pending" },
      ],
    ])(
      "answers %s when the reader misses the number of a mail with %s",
      async (
        answer,
        _what,
        shape,
        { warnings = NO_NUMBER, orderId = ORDER, status } = {},
      ) => {
        const home = await household();
        const target = await bankPurchase(home, {
          orderId: orderId ?? undefined,
          status,
        });
        const mail = await receive(home, target, {
          ...UNLINKED,
          stored: { ...UNLINKED.stored, orderKeys: [orderId ?? ORDER] },
          ...shape,
        });
        const { itemize } = await repairRun(home, target, {
          reading: { orderId: null, confidence: "low", warnings },
        });
        const order = { ...claim, orderId: orderId ?? ORDER };
        const result = await itemize({ ...mail.cite, order });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    /** The mail import gave up on this one: it found no order in it. */
    const GIVEN_UP = {
      linked: false,
      stored: {
        status: "unsettled",
        orderKeys: [ORDER],
        mailKeysChecksum: "a".repeat(64),
        importAttempts: { revision: "a".repeat(64), count: 2 },
      },
    } satisfies MailShape;
    const giveUp = async (
      home: Household,
      emailId: EmailId,
      kind: "unresolved" | "unrelated" = "unresolved",
    ) => {
      const importer = await insert(ctx.db, "run", {
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "completed",
        trigger: "manual",
        ledgerPartyId: home.party.id,
        actorName: home.party.name,
        actorEmail: "member@example.test",
        actorLedgerPartyShortcode: home.party.shortcode,
        actorLedgerPartyName: home.party.name,
        actorLedgerPartyKind: home.party.kind,
        actorUserId: ctx.actor.userId,
      });
      await q()
        .insert(runOperation)
        .values({
          runId: importer.id,
          operationId: `synthetic-mail-outcome:${emailId}`,
          kind: "target_outcome",
          state: "completed",
          inputFingerprint: "synthetic",
          completedAt: new Date(),
          result: {
            target: { entityKind: "email", entityId: emailId },
            mailOutcome: {
              checksum: "a".repeat(64),
              judgment: {
                kind,
                reason: "No order in this mail.",
                ...(kind === "unresolved" ? { category: "unknown" } : {}),
              },
            },
          },
        });
      await reconcileEmail(ctx.db, emailId);
    };

    it.each([
      ["without an order number", undefined],
      ["with its number in the mail", ORDER],
    ])(
      "takes an unlinked receipt for a purchase %s, and undo asks about the mail",
      async (_shape, orderId) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        const mail = await receive(home, target, GIVEN_UP);
        await giveUp(home, mail.emailId);
        const { itemize } = await repairRun(home, target);
        const receipt = applied(await itemize(mail.cite));
        expect(await mailState()).toMatchObject({
          emails: [{ row: { linkState: "linked", latestOutcome: "imported" } }],
          links: [{ row: { purchaseId: target.id, kind: "accepted" } }],
        });
        await undo(target.id, receipt.receiptRef);
        expect((await mailState()).emails).toMatchObject([
          { row: { status: "unsettled", latestOutcome: "needs_member" } },
        ]);
        const asked = await readEmailPurchaseLinks(
          ctx.db,
          [mail.emailId],
          null,
        );
        expect(asked.get(mail.emailId)).toMatchObject([
          { purchaseId: target.shortcode, state: "suggested" },
        ]);
      },
    );

    const listed = async (runId: RunId) =>
      (await loadPurchaseRepairContext(ctx.db, runId)).purchase!.emails;

    type EmailShortcode = Awaited<
      ReturnType<typeof receive>
    >["cite"]["emailShortcode"];
    /** A receipt as a Run on this purchase reads it. */
    const readReceipt = async (
      { id, dispatchEventId }: Awaited<ReturnType<typeof repairRun>>["run"],
      emailShortcode: EmailShortcode,
    ) => {
      const loaded = await loadRepairRun(ctx.db, id);
      if (!loaded || !("purchaseId" in loaded.input)) throw new Error("target");
      const { member, input } = loaded;
      const request = {
        purchaseShortcode: input.purchaseShortcode,
        emailShortcode,
      };
      return repairReceiptResult.parse(
        await readRepairReceipt(
          request,
          async (phase) => ({
            dispatch: dispatchEventId!,
            ...(await repairReceiptSource(
              ctx.db,
              member,
              input,
              request,
              id,
              dispatchEventId!,
              phase,
              (purchaseId) => offeredMails(ctx.db, loaded, purchaseId),
            )),
          }),
          async () => null,
        ),
      );
    };

    it.each([
      ["2026-02-04T00:30:00Z", DAY],
      ["2026-02-04T08:30:00Z", "2026-02-04"],
      [null, undefined],
    ])(
      "gives the household's day a linked receipt came: %s is %s",
      async (receivedAt, day) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          receivedAt: receivedAt === null ? null : new Date(receivedAt),
        });
        const { run: active } = await repairRun(home, target);
        const receipt = await readReceipt(active, mail.cite.emailShortcode);
        expect(receipt.text).toContain(ORDER);
        expect(receipt.receivedOn).toBe(day);
      },
    );

    it("lists the unlinked receipts of a Run's purchase, and lets it read only those", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const subject = "Your order".padEnd(300, "!");
      const mail = await receive(home, target, {
        ...GIVEN_UP,
        subject,
        receivedAt: new Date("2026-02-04T00:30:00Z"),
      });
      const forged = await receive(home, target, {
        ...GIVEN_UP,
        mark: "b",
        sender: "orders@forged.example",
      });
      const { run: active } = await repairRun(home, target);
      expect(await listed(active.id)).toEqual([
        {
          shortcode: mail.cite.emailShortcode,
          subject: subject.slice(0, 240),
          receiptAvailable: true,
          unlinked: true,
        },
      ]);
      const read = (emailShortcode: EmailShortcode) =>
        readReceipt(active, emailShortcode);
      expect(await read(mail.cite.emailShortcode)).toMatchObject({
        emailShortcode: mail.cite.emailShortcode,
        receivedOn: DAY,
      });
      await expect(read(forged.cite.emailShortcode)).rejects.toThrow(
        "This receipt is unavailable",
      );
    });

    it.each([
      ["2026-02-03T07:59:00Z", 0],
      ["2026-02-03T08:01:00Z", 1],
      ["2026-03-04T07:59:00Z", 1],
      ["2026-03-04T08:01:00Z", 0],
    ])(
      "counts the two weeks in the household's days: %s lists %i",
      async (receivedAt, count) => {
        const home = await household();
        const target = await bankPurchase(home, { date: "2026-02-17" });
        await receive(home, target, {
          ...GIVEN_UP,
          receivedAt: new Date(receivedAt),
        });
        const { run: active } = await repairRun(home, target);
        expect(await listed(active.id)).toHaveLength(count);
      },
    );

    /** A parcel notice in this mail, on a parcel of that purchase. */
    const shipFrom = async (emailId: EmailId, purchaseId: PurchaseId) => {
      const parcel = await insert(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purpose: "incoming",
      });
      await q()
        .update(shipment)
        .set({ purchaseId })
        .where(eq(shipment.id, parcel.id));
      const [mail] = await q()
        .select()
        .from(email)
        .where(eq(email.id, emailId));
      const sourceKey = `email:${emailId}`;
      const { checksum } = mail!;
      const [capture] = await q()
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum,
          emailId,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", mail!.shortcode),
            checksum,
          },
        })
        .returning();
      const [pkg] = await q()
        .insert(shipmentSourcePackage)
        .values({ sourceKey, packageKey: "one", shipmentId: parcel.id })
        .returning();
      const seen = new Date(`${DAY}T21:00:00Z`);
      await q()
        .insert(shipmentObservation)
        .values({
          shipmentId: parcel.id,
          sourceCaptureId: capture!.id,
          sourceKey,
          sourcePackageId: pkg!.id,
          occurrenceKey: "one",
          fingerprint: "synthetic",
          event: {
            sourceEventKey: null,
            kind: "in_transit",
            time: { kind: "date", value: DAY },
            timeBasis: "stated_event",
            rawStatus: "In transit",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: "SYNTHETIC-TRACK-1",
          },
          firstSeenAt: seen,
          lastSeenAt: seen,
        });
      await reconcileEmail(ctx.db, emailId);
    };
    it.each<
      [
        string,
        string | undefined,
        MailShape,
        (home: Household) => Promise<{ id: PurchaseId }>,
        ((emailId: EmailId, other: PurchaseId) => Promise<unknown>)?,
      ]
    >([
      [
        "on another purchase's parcel",
        undefined,
        {},
        (home) => bankPurchase(home, { date: "2026-02-04" }),
        shipFrom,
      ],
      [
        "on another member's parcel",
        undefined,
        {},
        async (home) => {
          const other = await bankPurchase(home, { date: "2026-02-04" });
          const party = await insert(ctx.db, "ledgerParty", {
            name: "Synthetic other member",
            kind: "member",
          });
          await q()
            .update(purchase)
            .set({ purchaserOverrideId: party.id })
            .where(eq(purchase.id, other.id));
          return other;
        },
        shipFrom,
      ],
      [
        "on a deleted purchase's parcel",
        undefined,
        {},
        (home) => emptyPurchase(home),
        async (emailId, other) => {
          await shipFrom(emailId, other);
          await q()
            .update(purchase)
            .set({ deletedAt: new Date() })
            .where(eq(purchase.id, other));
        },
      ],
      [
        "whose order numbers were read from older text",
        undefined,
        { stored: { ...GIVEN_UP.stored, mailKeysChecksum: "b".repeat(64) } },
        (home) => emptyPurchase(home),
      ],
      [
        "with another purchase's order number",
        undefined,
        {},
        (home) => bankPurchase(home, { date: "2026-02-04", orderId: ORDER }),
      ],
      [
        "for next month's renewal of its number",
        ORDER,
        { receivedAt: new Date("2026-03-05T20:00:00Z") },
        (home) => bankPurchase(home, { date: "2026-03-05" }),
      ],
      ...(["linked", "dismissed", "distinct"] as const).map(
        (decision) =>
          [
            `${decision} on a purchase deleted since`,
            undefined,
            { linked: true, decision },
            (home: Household) => emptyPurchase(home),
            (_mail: EmailId, other: PurchaseId) =>
              q()
                .update(purchase)
                .set({ deletedAt: new Date() })
                .where(eq(purchase.id, other)),
          ] satisfies [string, ...unknown[]],
      ),
    ])(
      "neither lists nor takes a mail %s",
      async (_what, orderId, shape, another, after) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        const other = await another(home);
        const mail = await receive(home, other, { ...GIVEN_UP, ...shape });
        await after?.(mail.emailId, other.id);
        const { run: active, itemize } = await repairRun(home, target);
        expect(await listed(active.id)).toEqual([]);
        expect(await refusal(() => itemize(mail.cite))).toBe("wrong_store");
      },
    );

    describe("beside a mail of the same order that is this purchase's", () => {
      type Mail = Awaited<ReturnType<typeof receive>>;
      type Setup = {
        /** The order numbers of the mail that is the purchase's already. */
        numbers?: string[];
        linked?: boolean;
        shape?: MailShape;
        more?: (
          home: Household,
          target: { id: PurchaseId },
          notice: Mail,
        ) => Promise<unknown>;
      };
      const numbered = (mark: string, orderKeys = [ORDER]) =>
        ({
          linked: false,
          mark,
          stored: {
            status: "unsettled",
            orderKeys,
            mailKeysChecksum: mark.repeat(64),
          },
        }) satisfies MailShape;
      const twoMails = async ({
        numbers,
        linked = false,
        shape,
        more,
      }: Setup) => {
        const home = await household();
        const target = await bankPurchase(home);
        const notice = await receive(home, target, {
          ...numbered("b", numbers),
          text: "Your parcel is on its way.",
          linked,
        });
        if (!linked) await shipFrom(notice.emailId, target.id);
        const mail = await receive(home, target, {
          ...numbered("a", [ORDER, "TEST-SHIPMENT-1"]),
          ...shape,
        });
        await more?.(home, target, notice);
        const { run: active, itemize, reads } = await repairRun(home, target);
        const found = (await listed(active.id)).find(
          ({ shortcode }) => shortcode === mail.cite.emailShortcode,
        );
        return { target, mail, active, itemize, reads, found };
      };
      const claimed = async (setup: Setup) => {
        const sent = await twoMails(setup);
        const before = await stateOf(sent.target.id);
        return {
          ...sent,
          before,
          result: await sent.itemize(sent.mail.cite),
        };
      };

      it.each<[string, Setup]>([
        ["linked", { linked: true }],
        ["the source of its parcel", {}],
        ["sent by nobody known", { shape: { headers: {} } }],
        ["a forwarded copy", { shape: { subject: "Fwd: Your order" } }],
      ])("asks two readers about it: %s", async (_what, setup) => {
        const sent = await claimed(setup);
        expect(sent.found).toMatchObject({ receiptAvailable: true });
        // Pi's tools refuse a key without a value.
        expect(sent.found).not.toHaveProperty("unlinked");
        expect(
          await readReceipt(sent.active, sent.mail.cite.emailShortcode),
        ).toMatchObject({ text: expect.stringContaining(ORDER) });
        const { receiptRef } = applied(sent.result);
        expect(sent.reads).toEqual([expect.objectContaining({ mail: true })]);
        expect(await lines(sent.target.id)).toMatchObject(ITEMS);
        await undo(sent.target.id, receiptRef);
        expect(await stateOf(sent.target.id)).toEqual(sent.before);
      });

      /** The other mail made another purchase's too. */
      const share: Setup["more"] = async (home, _target, notice) => {
        const other = await bankPurchase(home, { date: "2026-02-04" });
        const [event] = await q()
          .insert(orderMailEvent)
          .values({
            orderMailId: notice.id,
            event: "shipped",
            orderId: null,
            sourceKey: "synthetic-shared",
          })
          .returning({ id: orderMailEvent.id });
        await seedEmailLinkDecision(ctx.db, {
          eventId: event!.id,
          purchaseId: other.id,
          decision: "linked",
          evidenceChecksum: "b".repeat(64),
          decidedByUserId: ctx.actor.userId,
          proposedBy: "member",
        });
      };
      const proofless: [string, Setup][] = [
        ["has another number", { numbers: ["TEST-2002"] }],
        ["has no number", { numbers: [] }],
        ["is another purchase's too", { linked: true, more: share }],
        [
          "is beside a third with another number",
          {
            more: (home, target) =>
              receive(home, target, {
                ...numbered("c", ["TEST-2002"]),
                linked: true,
              }),
          },
        ],
      ];
      it.each(proofless)(
        "proves nothing when that mail %s",
        async (_what, setup) => {
          const { found } = await twoMails(setup);
          // One whose own mail gives another number takes no numbered mail.
          expect(found?.unlinked).toBe(
            setup.numbers?.length ? undefined : true,
          );
        },
      );

      it.each<[string, string, Setup]>([
        [
          "wrong_store",
          "another sender names the number",
          { shape: { sender: "orders@forged.example" } },
        ],
        [
          "unclear_evidence",
          "the store cancelled that order",
          {
            more: async (home, target) => {
              const cancelled = await receive(home, target, numbered("c"));
              await q().insert(orderMailEvent).values({
                orderMailId: cancelled.id,
                event: "cancelled",
                orderId: null,
                sourceKey: "synthetic-cancelled",
              });
            },
          },
        ],
      ])("answers %s when %s", async (reason, _what, setup) => {
        const { target, before, result, reads } = await claimed(setup);
        expect(result).toMatchObject({ reason });
        expect(reads).toEqual([]);
        expect(await stateOf(target.id)).toEqual(before);
      });
    });

    it("takes a mail that a parcel of this very purchase came from", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, GIVEN_UP);
      await shipFrom(mail.emailId, target.id);
      const { itemize } = await repairRun(home, target);
      applied(await itemize(mail.cite));
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });

    it.each([
      [
        "needs_member",
        "a renewal a month later",
        ORDER,
        "2026-03-05",
        "March 5",
      ],
      [
        "applied",
        "a month later, with the first order's day",
        ORDER,
        "2026-03-05",
        "February 3",
      ],
      [
        "needs_member",
        "an order placed after the payment",
        undefined,
        "2026-02-13",
        "February 13",
      ],
      ["applied", "at shipping", undefined, "2026-02-13", "February 3"],
      ["applied", "at shipping, numbered", ORDER, "2026-02-13", "February 3"],
    ])(
      "answers %s for a linked mail of %s",
      async (answer, _what, orderId, came, placed) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        const mail = await receive(home, target, {
          text: pageText().replace("February 3", placed),
          receivedAt: new Date(`${came}T20:00:00Z`),
        });
        const orderedAt = placed === "February 3" ? DAY : came;
        const { itemize } = await repairRun(home, target, {
          reading: { orderedAt },
        });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, orderedAt },
        });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    const MONTH_LATER = "2026-03-05";
    const beside =
      (options: Parameters<typeof bankPurchase>[1]) => (home: Household) =>
        bankPurchase(home, options);
    const nothing = async () => {};
    it.each<[string, string, string | null, (home: Household) => unknown]>([
      ["needs_member", "its own day", "March 5", nothing],
      ["needs_member", "no day", null, nothing],
      [
        "unclear_evidence",
        "the first one's day, its own purchase recorded",
        "February 3",
        beside({ date: MONTH_LATER }),
      ],
      [
        "unclear_evidence",
        "the first one's day, as its own purchase does",
        "February 3",
        beside({ paidOn: MONTH_LATER }),
      ],
      [
        "applied",
        "the first one's day, its own purchase not recorded",
        "February 3",
        nothing,
      ],
    ])(
      "answers %s for a monthly renewal linked to the first month that prints %s",
      async (answer, _what, printed, renewal) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        await renewal(home);
        const mail = await receive(home, target, {
          text: printed
            ? pageText().replace("February 3", printed)
            : pageText().replace("Order placed February 3, 2026\n", ""),
          receivedAt: new Date(`${MONTH_LATER}T20:00:00Z`),
        });
        const orderedAt = printed === "February 3" ? DAY : MONTH_LATER;
        const { itemize } = await repairRun(home, target, {
          reading: { orderedAt: printed ? orderedAt : null },
        });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, orderedAt },
        });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it("takes the day an unlinked mail came when neither reader finds one", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const mail = await receive(home, target, {
        ...UNLINKED,
        text: pageText().replace("Order placed February 3, 2026\n", ""),
        receivedAt: new Date(`${DAY}T20:00:00Z`),
      });
      const { itemize } = await repairRun(home, target, {
        reading: { orderedAt: null },
      });
      const order = { ...claim, orderedAt: null };
      applied(await itemize({ ...mail.cite, order }));
      expect(await itemize({ requestKey: "page", order })).toMatchObject({
        status: "refused",
      });
    });

    const WEEK_LATER = "2026-02-10";
    const atSisterStore = async (home: Household) => {
      await q()
        .update(vendorTable)
        .set({ browserDomains: ["amazon.com"] })
        .where(eq(vendorTable.id, home.vendor.id));
      const vendor = await insert(ctx.db, "vendor", {
        name: "Synthetic outlet",
        website: "https://wholefoodsmarket.com",
      });
      await bankPurchase(
        { ...home, vendor },
        { date: WEEK_LATER, orderId: `#${ORDER.toLowerCase()}` },
      );
    };
    const withSecondStore = async (home: Household) => {
      const other = await bankPurchase(home, { date: WEEK_LATER });
      const store = await insert(ctx.db, "vendor", { name: "Another shop" });
      await q()
        .update(purchase)
        .set({ vendorId: store.id })
        .where(eq(purchase.id, other.id));
    };
    const ownedBy =
      (kind: "nobody" | "another member") => async (home: Household) => {
        const other = await bankPurchase(home, { date: WEEK_LATER });
        const party =
          kind === "nobody"
            ? null
            : await insert(ctx.db, "ledgerParty", {
                name: "Synthetic other member",
                kind: "member",
              });
        await q()
          .update(purchase)
          .set({ purchaserOverrideId: party?.id ?? null })
          .where(eq(purchase.id, other.id));
      };
    it.each<[string, string, (home: Household) => unknown]>([
      [
        "unclear_evidence",
        "an unnumbered purchase",
        beside({ date: WEEK_LATER }),
      ],
      [
        "unclear_evidence",
        "a sister store's purchase with the same number",
        atSisterStore,
      ],
      ["unclear_evidence", "a purchase nobody owns", ownedBy("nobody")],
      [
        "unclear_evidence",
        "another member's purchase",
        ownedBy("another member"),
      ],
      [
        "applied",
        "a purchase with a number of its own",
        beside({ date: WEEK_LATER, orderId: "TEST-1002" }),
      ],
      [
        "applied",
        "a purchase of another amount",
        beside({ date: WEEK_LATER, amount: 21 }),
      ],
      ["applied", "another store's purchase", withSecondStore],
      ["applied", "a purchase as far from it", beside({ date: "2026-02-17" })],
      [
        "applied",
        "the order's own shipping mail",
        (home) =>
          receive(
            home,
            { id: parseEntityId("purchase", crypto.randomUUID()) },
            {
              ...GIVEN_UP,
              mark: "b",
              stored: { ...GIVEN_UP.stored, mailKeysChecksum: "b".repeat(64) },
            },
          ),
      ],
    ])(
      "answers %s for an unlinked receipt from a week later beside %s",
      async (answer, _what, besides) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const mail = await receive(home, target, {
          ...GIVEN_UP,
          receivedAt: new Date(`${WEEK_LATER}T20:00:00Z`),
        });
        await besides(home);
        const { itemize } = await repairRun(home, target);
        const result = await itemize(mail.cite);
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it.each<[string, string, string[], string?]>([
      ["applied", "another order's number", ["TEST-1002"]],
      ["unclear_evidence", "this number too", ["TEST-1002", ORDER]],
      ["unclear_evidence", "no number", []],
      [
        "unclear_evidence",
        "a number read from older text",
        ["TEST-1002"],
        "c".repeat(64),
      ],
    ])(
      "answers %s beside a nearer unnumbered purchase whose own mail names %s",
      async (answer, _what, orderKeys, mailKeysChecksum = "b".repeat(64)) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const other = await bankPurchase(home, { date: "2026-02-06" });
        await receive(home, other, {
          mark: "b",
          receivedAt: new Date("2026-02-06T20:00:00Z"),
          stored: { orderKeys, mailKeysChecksum },
        });
        const mail = await receive(home, target, {
          receivedAt: new Date("2026-02-05T20:00:00Z"),
        });
        const { itemize } = await repairRun(home, target);
        const result = await itemize(mail.cite);
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it("takes two receipts of one amount and day, each by its own number", async () => {
      const home = await household();
      for (const [mark, orderId] of [
        ["a", ORDER],
        ["b", "TEST-1002"],
      ] as const) {
        const target = await bankPurchase(home, { orderId });
        const mail = await receive(home, target, {
          linked: false,
          mark,
          text: pageText().replace(ORDER, orderId),
          stored: { orderKeys: [orderId], mailKeysChecksum: mark.repeat(64) },
        });
        const { itemize } = await repairRun(home, target, {
          reading: { orderId },
        });
        applied(await itemize({ ...mail.cite, order: { ...claim, orderId } }));
        expect(await lines(target.id)).toMatchObject(ITEMS);
      }
    });

    it.each<[string, (home: Household, id: EmailId) => Promise<unknown>]>([
      ["a later import", (home, id) => giveUp(home, id, "unrelated")],
      [
        "a member",
        (_home, id) =>
          q()
            .update(email)
            .set({
              classification: "unrelated",
              classificationStage: "resolution",
            })
            .where(eq(email.id, id)),
      ],
    ])(
      "undo leaves a mail closed that %s closed since",
      async (_who, close) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, GIVEN_UP);
        await giveUp(home, mail.emailId);
        const { itemize } = await repairRun(home, target);
        const receipt = applied(await itemize(mail.cite));
        await close(home, mail.emailId);
        await undo(target.id, receipt.receiptRef);
        expect((await mailState()).emails).toMatchObject([
          { row: { status: "completed" } },
        ]);
      },
    );

    it("undo gives back the mail as it was when booked, not when read", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, {
        ...GIVEN_UP,
        linked: true,
      });
      const { itemize } = await repairRun(home, target);
      const read = async () => {
        await q()
          .update(email)
          .set({ status: "completed" })
          .where(eq(email.id, mail.emailId));
        return readingOf({ answers: YES });
      };
      const receipt = applied(await itemize(mail.cite, {}, { read }));
      const chosen = () =>
        memberChosenCharge(ctx.db, {
          emailId: mail.emailId,
          rawChecksum: "a".repeat(64),
        });
      expect(await chosen()).toBe(target.id);
      await undo(target.id, receipt.receiptRef);
      expect((await mailState()).emails).toMatchObject([
        { row: { status: "completed" } },
      ]);
      // Its link stays, but permits no import from before the undo.
      expect(await chosen()).toBeNull();
    });

    it("trusts a rival's order number only from its current text", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, UNLINKED);
      await receive(home, target, {
        ...GIVEN_UP,
        mark: "b",
        text: pageText().replace(ORDER, "TEST-1002"),
      });
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("unclear_evidence");
    });

    it.each([
      ["applied", "with an order number", ORDER],
      ["unclear_evidence", "without one", undefined],
    ])(
      "answers %s for a purchase %s whose store sent thirteen mails",
      async (answer, _what, orderId) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        for (const mark of "bcdef0123456")
          await receive(home, target, {
            mark,
            text: "Your order is on its way",
          });
        const mail = await receive(home, target);
        const { itemize } = await repairRun(home, target);
        const result = await itemize(mail.cite);
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it.each<
      [
        string,
        string,
        MailShape,
        { orderId?: string; amount?: number; claim?: Partial<Claim> }?,
      ]
    >([
      ["source_unusable", "a mail without its time", { receivedAt: null }],
      [
        "needs_member",
        "a mail that announces a later charge",
        { receivedAt: new Date("2026-01-30T20:00:00Z") },
      ],
      ["wrong_store", "a mail a member dismissed", { decision: "dismissed" }],
      ["wrong_store", "a mail marked distinct", { decision: "distinct" }],
      [
        "wrong_store",
        "an unrelated mail",
        { linked: false, stored: { classification: "unrelated" } },
      ],
      [
        "wrong_store",
        "a mail Cubby is unsure about",
        { linked: false, stored: { classification: "uncertain" } },
      ],
      [
        "wrong_store",
        "a mail still being imported",
        { linked: false, stored: { status: "researching" } },
      ],
      [
        "wrong_store",
        "an unlinked mail without the recorded number",
        { linked: false, stored: { orderKeys: ["TEST-1002"] } },
        { orderId: ORDER },
      ],
      ["source_unusable", "a mail without text", { text: " " }],
      ["claim_mismatch", "another printed total", { text: pageText("21.00") }],
      ["needs_member", "another recorded amount", {}, { amount: 21 }],
      ["wrong_target", "another order number", {}, { orderId: "OTHER" }],
    ])(
      "answers %s for %s and writes nothing",
      async (reason, _what, shape, options = {}) => {
        const home = await household();
        const target = await bankPurchase(home, options);
        const mail = await receive(home, target, shape);
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe(reason);
      },
    );

    it("refuses a linked mail whose stored copy is gone", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target);
      await q()
        .update(orderMail)
        .set({ contentObjectKey: null })
        .where(eq(orderMail.id, mail.id));
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("wrong_store");
    });

    const forwarded = {
      html: `<p>---------- Forwarded message ---------</p><pre>${pageText()}</pre>`,
    };
    it.each<[string, MailShape]>([
      ["from the store", {}],
      ["without its sender's proof", { headers: {} }],
      ["that a mailbox sent on", { subject: "Fwd: Your order", ...forwarded }],
      ["from another address", { sender: "Store <orders@forged.example>" }],
      ["that nothing links", UNLINKED],
    ])(
      "takes a mail %s once one final charge equals its total",
      async (_what, shape) => {
        const home = await household();
        const target = await bankPurchase(home, { status: "pending" });
        const mail = await receive(home, target, shape);
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe("needs_member");

        await q().update(financialTransaction).set({ status: "posted" });
        const before = await stateOf(target.id);
        const { itemize: again } = await repairRun(home, target);
        const { receiptRef } = applied(await again(mail.cite));
        expect(await lines(target.id)).toMatchObject(ITEMS);
        await undo(target.id, receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
      },
    );

    const PLATFORM = "no-reply@messaging.squareup.com";
    it.each<[string, string, string, string?, string[]?]>([
      ["applied", "in its sender", `Synthetic ceramics <${PLATFORM}>`],
      [
        "applied",
        "in its subject",
        PLATFORM,
        "Receipt from Synthetic ceramics",
      ],
      ["applied", "by an alias", `Pine and Co. <${PLATFORM}>`],
      ["wrong_store", "nowhere", `Pine shop <${PLATFORM}>`],
      ["wrong_store", "only in part", `Synthetic ceramicsware <${PLATFORM}>`],
      [
        "wrong_store",
        "nowhere, from an address learned for the store,",
        `Pine shop <${PLATFORM}>`,
        "Your order",
        [PLATFORM],
      ],
      [
        "wrong_store",
        "from a personal mailbox",
        "Synthetic ceramics <synthetic.ceramics@gmail.com>",
      ],
    ])(
      "answers %s for an ordering platform's mail that names the store %s",
      async (answer, _what, sender, subject, orderEmailSenders = []) => {
        const home = await household();
        await q()
          .update(vendorTable)
          .set({ aliases: ["Pine and Co"], orderEmailSenders })
          .where(eq(vendorTable.id, home.vendor.id));
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          ...UNLINKED,
          sender,
          subject,
        });
        const { itemize } = await repairRun(home, target);
        const result = await itemize(mail.cite);
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it.each<[string, string, Parameters<typeof bankPurchase>[1], boolean?]>([
      ["unclear_evidence", "of the same amount", { date: "2026-02-16" }],
      ["unclear_evidence", "of another member", { date: "2026-02-16" }, true],
      ["applied", "of another amount", { date: "2026-02-16", amount: 21 }],
      ["applied", "of the same amount weeks later", { date: "2026-02-20" }],
      [
        "applied",
        "with its own number",
        { date: "2026-02-16", orderId: "TEST-1002" },
      ],
    ])(
      "answers %s for a mail nothing links beside a farther purchase %s",
      async (answer, _what, options, isOthers) => {
        const home = await household();
        const target = await bankPurchase(home);
        const other = await bankPurchase(home, options);
        if (isOthers) {
          const party = await insert(ctx.db, "ledgerParty", {
            name: "Synthetic other member",
            kind: "member",
          });
          await q()
            .update(purchase)
            .set({ purchaserOverrideId: party.id })
            .where(eq(purchase.id, other.id));
        }
        const mail = await receive(home, target, UNLINKED);
        const { itemize } = await repairRun(home, target);
        const result = await itemize(mail.cite);
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    describe("that nothing links, beside what speaks against it", () => {
      const answerOf = async (
        home: Household,
        target: Awaited<ReturnType<typeof bankPurchase>>,
        shape: MailShape = {},
        orderId: string | null = ORDER,
      ) => {
        const mail = await receive(home, target, { ...UNLINKED, ...shape });
        const reading = { orderId };
        const { itemize } = await repairRun(home, target, { reading });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, ...reading },
        });
        return "reason" in result ? result.reason : result.status;
      };
      type Tender = Claim["payments"][number]["tender"];
      const NUMBERLESS = {
        text: pageText().replace(`Order # ${ORDER}\n`, ""),
        stored: { ...UNLINKED.stored, orderKeys: [] },
      } satisfies MailShape;

      it.each([
        ["applied", "of another amount", { orderId: "TEST-1002", amount: 21 }],
        ["unclear_evidence", "with its own number", { orderId: "TEST-1002" }],
      ])(
        "answers %s without a number beside a purchase %s",
        async (answer, _what, options) => {
          const home = await household();
          const target = await bankPurchase(home);
          await bankPurchase(home, options);
          expect(await answerOf(home, target, NUMBERLESS, null)).toBe(answer);
        },
      );

      it("refuses the receipt of a purchase whose page is booked already", async () => {
        const home = await household();
        const first = await bankPurchase(home, { orderId: ORDER });
        const target = await bankPurchase(home);
        const { itemize } = await repairRun(home, first);
        applied(await itemize());
        expect(await answerOf(home, target, NUMBERLESS, null)).toBe(
          "unclear_evidence",
        );
      });

      it.each<
        [
          string,
          "cancelled" | "refunded",
          string,
          MailShape,
          { orderId?: string; key?: string }?,
        ]
      >([
        ["unclear_evidence", "cancelled", "an unlinked mail", UNLINKED],
        ["unclear_evidence", "refunded", "an unlinked mail", UNLINKED],
        [
          "unclear_evidence",
          "cancelled",
          "a numbered purchase",
          UNLINKED,
          { orderId: ORDER },
        ],
        [
          "applied",
          "cancelled",
          "another order",
          UNLINKED,
          { key: "TEST-1002" },
        ],
        ["applied", "refunded", "a linked mail", { ...UNLINKED, linked: true }],
        [
          "applied",
          "refunded",
          "a numbered purchase's linked mail",
          { ...UNLINKED, linked: true },
          { orderId: ORDER },
        ],
      ])(
        "answers %s when another mail says the order was %s: %s",
        async (answer, event, _what, shape, { orderId, key = ORDER } = {}) => {
          const home = await household();
          const target = await bankPurchase(home, { orderId });
          const notice = await receive(home, target, {
            linked: false,
            mark: "b",
            text: "About your order",
            receivedAt: new Date("2026-02-08T20:00:00Z"),
            stored: { orderKeys: [key], mailKeysChecksum: "b".repeat(64) },
          });
          await q()
            .insert(orderMailEvent)
            .values({
              orderMailId: notice.id,
              event,
              orderId: null,
              sourceKey: `synthetic-${event}`,
            });
          expect(await answerOf(home, target, shape)).toBe(answer);
        },
      );

      it.each([
        ["its sender", "Synthetic store <orders@mail.store.example>"],
        ["the name on a platform", `Synthetic ceramics <${PLATFORM}>`],
      ])(
        "refuses a mail recorded as another store's, whatever %s says",
        async (_what, sender) => {
          const home = await household();
          const target = await bankPurchase(home);
          const other = await insert(ctx.db, "vendor", {
            name: "Synthetic ceramics studio",
          });
          const mail = await receive(home, target, { ...UNLINKED, sender });
          await q()
            .update(orderMail)
            .set({ vendorId: other.id })
            .where(eq(orderMail.id, mail.id));
          const { itemize } = await repairRun(home, target);
          expect(await refusal(() => itemize(mail.cite))).toBe("wrong_store");
        },
      );

      it.each([
        ["wrong_store", "without the number", undefined],
        ["applied", "with it", ORDER],
      ])(
        "answers %s for a sister store's mail on a purchase %s",
        async (answer, _what, orderId) => {
          const home = await household();
          await atSisterStore(home);
          await q().update(purchase).set({ deletedAt: new Date() });
          const target = await bankPurchase(home, { orderId });
          const sender = "orders@wholefoodsmarket.com";
          expect(await answerOf(home, target, { sender })).toBe(answer);
        },
      );

      it.each<[string, string, string, MailShape, Tender, Tender, string?]>([
        [
          "applied",
          "an unknown card, and the bank says a phone paid,",
          "9999",
          UNLINKED,
          "card",
          "card",
          "APLPAY SYNTHETIC STORE",
        ],
        [
          "account_conflict",
          "another account's card, and the bank says a phone paid,",
          "7777",
          UNLINKED,
          "card",
          "card",
          "APLPAY SYNTHETIC STORE",
        ],
        [
          "account_conflict",
          "an unknown card",
          "9999",
          UNLINKED,
          "card",
          "card",
        ],
        [
          "account_conflict",
          "an unknown card, one says a wallet's,",
          "9999",
          UNLINKED,
          "wallet",
          "card",
        ],
        ["applied", "a wallet's device", "9999", UNLINKED, "wallet", "wallet"],
        [
          "account_conflict",
          "a wallet and another account's card",
          "7777",
          UNLINKED,
          "wallet",
          "wallet",
        ],
        [
          "applied",
          "an unknown card, though linked,",
          "9999",
          {},
          "card",
          "card",
        ],
      ])(
        "answers %s for a numbered purchase's mail that names %s",
        async (answer, _what, cardLastFour, shape, own, other, merchant) => {
          const home = await household();
          const { card, party } = home;
          await insert(ctx.db, "financialAccount", {
            name: "Other synthetic card",
            identity: card.identity,
            ledgerPartyId: party.id,
            cardNumbers: [{ ...card.cardNumbers[0]!, last4: "7777" }],
          });
          const target = await bankPurchase(home, { orderId: ORDER });
          if (merchant)
            await q().update(financialTransaction).set({ merchant });
          const text = pageText().replace("4242", cardLastFour);
          const mail = await receive(home, target, { ...shape, text });
          const paidBy = (tender: Tender) => ({
            ...claim,
            payments: [
              {
                tender,
                label: `Visa ending in ${cardLastFour}`,
                amount: 20,
                cardLastFour,
              },
            ],
          });
          const reading = claimAsExtraction(paidBy(other));
          const { itemize } = await repairRun(home, target, { reading });
          const result = await itemize({ ...mail.cite, order: paidBy(own) });
          expect("reason" in result ? result.reason : result.status).toBe(
            answer,
          );
        },
      );

      it.each([
        ["unclear_evidence", "pending"],
        ["unclear_evidence", "researching"],
        ["applied", "completed"],
      ] as const)(
        "answers %s beside the purchase's own mail that is %s",
        async (answer, status) => {
          const home = await household();
          const target = await bankPurchase(home);
          await receive(home, target, {
            mark: "b",
            text: "Your parcel is on its way.",
            stored: { status },
          });
          expect(await answerOf(home, target)).toBe(answer);
        },
      );
    });

    describe("from another address beside a final charge", () => {
      const sender = "orders@forged.example";

      it.each<[string, string, MailShape]>([
        ["wrong_store", "nothing links", { linked: false }],
        ["wrong_store", "a member marked distinct", { decision: "distinct" }],
        [
          "needs_member",
          "came well before the charge",
          { receivedAt: new Date("2026-01-10T20:00:00Z") },
        ],
        ["claim_mismatch", "prints another total", { text: pageText("21.00") }],
      ])("answers %s for a mail that %s", async (reason, _what, shape) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, { sender, ...shape });
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe(reason);
      });

      it("refuses a mail that is linked to another purchase too", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, { sender });
        const other = await bankPurchase(home, { amount: 1 });
        const [event] = await q()
          .insert(orderMailEvent)
          .values({
            orderMailId: mail.id,
            event: "shipped",
            orderId: null,
            sourceKey: "synthetic-other",
          })
          .returning({ id: orderMailEvent.id });
        await seedEmailLinkDecision(ctx.db, {
          eventId: event!.id,
          purchaseId: other.id,
          decision: "linked",
          evidenceChecksum: mail.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "member",
        });
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe(
          "unclear_evidence",
        );
      });

      it("books beside a free mail of that address with the same total", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, { sender });
        await receive(home, target, {
          mark: "b",
          sender,
          linked: false,
          text: pageText().replaceAll(ORDER, "TEST-1002"),
        });
        const { itemize } = await repairRun(home, target);
        applied(await itemize(mail.cite));
        expect(await lines(target.id)).toMatchObject(ITEMS);
      });

      it("refuses a total that two charges paid together", async () => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const [first] = await q().select().from(financialTransaction);
        await q()
          .update(financialTransaction)
          .set({ amount: 1200n })
          .where(eq(financialTransaction.id, first!.id));
        await q()
          .update(financialTransactionAllocation)
          .set({ amountMinor: 1200n });
        const second = await seedBankTransaction(ctx.db, {
          accountId: home.card.id,
          kind: "purchase",
          status: "posted",
          amount: 800n,
          transactionDate: DAY,
          postedDate: DAY,
          merchant: home.vendor.name,
        });
        await q().insert(financialTransactionAllocation).values({
          transactionId: second.id,
          purchaseId: target.id,
          amountMinor: 800n,
        });
        const mail = await receive(home, target, { sender });
        const { itemize } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe("needs_member");
      });
    });

    it.each(["cancelled", "refunded"] as const)(
      "refuses a mail that Cubby knows as %s, until that is replaced",
      async (event) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const mail = await receive(home, target);
        const [known] = await q()
          .insert(orderMailEvent)
          .values({
            orderMailId: mail.id,
            event,
            orderId: null,
            sourceKey: `synthetic-${event}`,
          })
          .returning({ id: orderMailEvent.id });
        const { itemize, reads } = await repairRun(home, target);
        expect(await refusal(() => itemize(mail.cite))).toBe(
          "unclear_evidence",
        );
        expect(reads).toEqual([]);
        await q()
          .update(orderMailEvent)
          .set({ supersededAt: new Date() })
          .where(eq(orderMailEvent.id, known!.id));
        const again = await repairRun(home, target);
        applied(await again.itemize(mail.cite));
      },
    );

    it("refuses another member's mail", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      const mail = await receive(home, target, { ledgerPartyId: other.id });
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("wrong_store");
    });

    it("refuses a purchase on another member's store account", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      const account = await insert(ctx.db, "vendorAccount", {
        ledgerPartyId: other.id,
        vendorId: home.vendor.id,
      });
      await q()
        .update(purchase)
        .set({ vendorAccountId: account.id })
        .where(eq(purchase.id, target.id));
      const mail = await receive(home, target);
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("account_conflict");
    });

    it.each([
      ["whose stored copy is gone", { contentObjectKey: null }],
      ["never stored", null],
    ])("leaves a rival mail %s to the member", async (_what, cleared) => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, UNLINKED);
      const rival = await receive(home, target, { mark: "b", linked: false });
      if (cleared)
        await q()
          .update(orderMail)
          .set(cleared)
          .where(eq(orderMail.id, rival.id));
      else
        await q()
          .update(email)
          .set({ orderMailId: null })
          .where(eq(email.id, rival.emailId));
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("unclear_evidence");
    });

    const PAID = `Your payment\nTotal $20.00\nOrder ${ORDER}`;
    it.each<[string, string, MailShape, (string | null)?]>([
      ["applied", "a copy of it", {}, null],
      ["applied", "one that prints its number", { text: PAID }],
      [
        "unclear_evidence",
        "a refund that prints its number",
        { text: PAID, subject: "Your refund" },
      ],
      [
        "unclear_evidence",
        "one that prints a longer number",
        { text: PAID.replace(ORDER, `${ORDER}-2`) },
      ],
    ])(
      "answers %s beside a mail nothing was read from: %s",
      async (answer, _what, shape, orderId = ORDER) => {
        const home = await household();
        const target = await bankPurchase(home);
        const text = orderId
          ? pageText()
          : pageText().replace(`Order # ${ORDER}\n`, "");
        const unread = { ...UNLINKED, stored: { orderKeys: null } };
        const mail = await receive(home, target, {
          ...UNLINKED,
          text,
          stored: { ...UNLINKED.stored, orderKeys: orderId ? [orderId] : [] },
        });
        await receive(home, target, { text, ...unread, ...shape, mark: "b" });
        const reading = { orderId };
        const { itemize } = await repairRun(home, target, { reading });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, ...reading },
        });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it("takes a claim again without the number that only it gives", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, UNLINKED);
      const { itemize, reads } = await repairRun(home, target, {
        reading: { orderId: null },
      });
      const again = (order: Partial<Claim>, requestKey: string) =>
        itemize({ ...mail.cite, order: { ...claim, ...order }, requestKey });
      const refused = await itemize(mail.cite);
      expect(refused).toMatchObject({
        reason: "unclear_evidence",
        field: "orderId",
      });
      expect("detail" in refused && refused.detail).toContain("null orderId");
      expect(
        await refusal(() =>
          again({ orderId: null, orderedAt: "2026-02-04" }, "second"),
        ),
      ).toBe("already_done");
      applied(await again({ orderId: null }, "third"));
      expect(reads).toHaveLength(1);
    });

    it.each<
      [
        string,
        string,
        (home: Household, target: { id: PurchaseId }) => Promise<unknown>,
        boolean?,
      ]
    >([
      ["applied", "nothing else", async () => {}],
      [
        "unclear_evidence",
        "another purchase of that number",
        (home) => bankPurchase(home, { orderId: ORDER, amount: 21 }),
        true,
      ],
      [
        "unclear_evidence",
        "a mail that the order of that number was refunded",
        async (home, target) => {
          const notice = await receive(home, target, {
            ...UNLINKED,
            mark: "b",
            text: "About your order",
            stored: { ...UNLINKED.stored, mailKeysChecksum: "b".repeat(64) },
          });
          await q().insert(orderMailEvent).values({
            orderMailId: notice.id,
            event: "refunded",
            orderId: null,
            sourceKey: "synthetic-refunded",
          });
        },
      ],
      [
        "needs_member",
        "a member's word that the order is not this purchase",
        (_home, target) =>
          q()
            .insert(decision)
            .values({
              channel: "assignment",
              kind: "set",
              subject: `repairLine:${target.id}`,
              slot: "orderId",
              field: "orderId",
              value: { orderKey: orderMemoryKey(ORDER) },
              actorKind: "member",
            }),
      ],
    ])(
      "answers %s to a claim without the number the second reader finds, beside %s",
      async (answer, _what, prepare, omitStoredOrderKeys) => {
        const home = await household();
        const target = await bankPurchase(home);
        await prepare(home, target);
        const mail = await receive(
          home,
          target,
          omitStoredOrderKeys
            ? { ...UNLINKED, stored: { ...UNLINKED.stored, orderKeys: [] } }
            : UNLINKED,
        );
        const { itemize } = await repairRun(home, target);
        const order = { ...claim, orderId: null };
        const result = await itemize({ ...mail.cite, order });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it("leaves two mails with the same total to the member", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, UNLINKED);
      await receive(home, target, {
        mark: "b",
        linked: false,
        text: pageText().replace(ORDER, "TEST-1002"),
      });
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize(mail.cite))).toBe("unclear_evidence");
    });

    it.each([
      ["amount", {}],
      ["payment", { statedTotal: moneyToMinor(20) }],
    ])("refuses a purchase with no recorded %s", async (_what, recorded) => {
      const home = await household();
      const [target] = await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          {
            vendorId: home.vendor.id,
            date: DAY,
            orderId: ORDER,
            purchaserOverrideId: home.party.id,
            ...recorded,
          },
        ],
        systemActor(),
      );
      const mail = await receive(home, target!);
      const { itemize } = await repairRun(home, target!);
      expect(await refusal(() => itemize(mail.cite))).toBe("needs_member");
    });

    it("writes nothing while stopped or when the mail goes away under the reader", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target);
      const { itemize } = await repairRun(home, target);
      const before = await stateOf();
      const read = async () => {
        await q()
          .update(orderMail)
          .set({ contentObjectKey: null })
          .where(eq(orderMail.id, mail.id));
        return readingOf();
      };
      expect(await itemize(mail.cite, {}, { read })).toMatchObject({
        reason: "source_unusable",
      });
      expect(await stateOf()).toEqual(before);
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      expect(await refusal(() => itemize(mail.cite))).toBe("stopped");
    });

    it("itemizes from multiple partial-fulfillment emails, deduplicating shipped and delivered notices, replays regardless of order, and undoes across every email", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const confirm = await receive(home, target, {
        mark: "m1",
        subject: "Thanks for your order",
        receivedAt: new Date(`${DAY}T10:00:00Z`),
        text: [
          `Order # ${ORDER}`,
          "Order placed February 3, 2026",
          "We received your order and will email as items ship.",
          "Order Total: $20.00",
        ].join("\n"),
        stored: { orderKeys: [ORDER], mailKeysChecksum: "m1".repeat(64) },
      });
      const ship1 = await receive(home, target, {
        mark: "m2",
        subject: "Shipment 1 of 2 shipped",
        receivedAt: new Date(`${DAY}T14:00:00Z`),
        text: [
          `Order # ${ORDER}`,
          "Shipped item:",
          "Pine mug $11.00",
          "Sales tax $2.00",
          "Order Total: $20.00",
        ].join("\n"),
        stored: { orderKeys: [ORDER], mailKeysChecksum: "m2".repeat(64) },
      });
      const ship2 = await receive(home, target, {
        mark: "m3",
        subject: "Shipment 2 of 2 shipped",
        receivedAt: new Date(`${DAY}T16:00:00Z`),
        text: [
          `Order # ${ORDER}`,
          "Shipped item:",
          "Oak tray $7.00",
          "Sales tax $2.00",
          "Order Total: $20.00",
        ].join("\n"),
        stored: { orderKeys: [ORDER], mailKeysChecksum: "m3".repeat(64) },
      });
      const deliv1 = await receive(home, target, {
        mark: "m4",
        subject: "Delivered: Pine mug",
        receivedAt: new Date(`${DAY}T20:00:00Z`),
        text: [
          `Order # ${ORDER}`,
          "Delivered item:",
          "Pine mug $11.00",
          "Sales tax $2.00",
          "Order Total: $20.00",
        ].join("\n"),
        stored: { orderKeys: [ORDER], mailKeysChecksum: "m4".repeat(64) },
      });
      const allCodes = [
        confirm.cite.emailShortcode,
        ship1.cite.emailShortcode,
        ship2.cite.emailShortcode,
        deliv1.cite.emailShortcode,
      ];

      const { itemize, reads } = await repairRun(home, target);
      const before = await stateOf(target.id);
      const multiOrder: Claim = {
        ...claim,
        orderId: ORDER,
        total: 20,
        subtotal: 18,
        lines: [
          {
            title: "Pine mug",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 11,
          },
          {
            title: "Oak tray",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 7,
          },
        ],
        charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
      };
      const read = async (bundle: Parameters<typeof reads.push>[0]) => {
        reads.push(bundle);
        return readingOf({
          orderId: ORDER,
          total: 20,
          subtotal: 18,
          lines: [
            {
              title: "Pine mug",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 11,
              sku: null,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
            {
              title: "Oak tray",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 7,
              sku: null,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
          ],
          charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
        });
      };

      const receipt = applied(
        await itemize(
          { pageRef: undefined, emailShortcodes: allCodes, order: multiOrder },
          {},
          { read },
        ),
      );
      expect(reads).toHaveLength(1);
      expect(reads[0]!.multiMail).toBe(true);
      expect(reads[0]!.compactText).toContain("Email 1 of 4");
      expect(reads[0]!.compactText).toContain("Email 4 of 4");
      expect(await lines(target.id)).toMatchObject([
        { name: "Oak tray", cost: moneyToMinor(7) },
        { name: "Pine mug", cost: moneyToMinor(11) },
        { name: "Sales tax", cost: moneyToMinor(2) },
      ]);
      // Composite observation must keep emailId null so per-email checksum
      // checks in accepted-order-read never see a mismatched composite digest.
      expect(
        await q()
          .select({
            kind: sourceOrderObservation.sourceKind,
            emailId: sourceOrderObservation.emailId,
          })
          .from(sourceOrderObservation),
      ).toEqual([{ kind: "mail_message", emailId: null }]);

      // Replay with permuted emailShortcodes order returns the same receipt.
      expect(
        applied(
          await itemize(
            {
              pageRef: undefined,
              emailShortcodes: [...allCodes].toReversed(),
              order: multiOrder,
            },
            {},
            { read },
          ),
        ),
      ).toMatchObject({
        replayed: true,
        receiptRef: receipt.receiptRef,
      });

      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    it("refuses multi-email itemization when an email belongs to another order or carries a cancellation", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const own = await receive(home, target, {
        mark: "o1",
        text: `Order # ${ORDER}\nPine mug $11.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "o1".repeat(64) },
      });
      const other = await receive(home, target, {
        mark: "o2",
        text: "Order # OTHER-999\nOak tray $9.00\nOrder Total: $20.00",
        stored: { orderKeys: ["OTHER-999"], mailKeysChecksum: "o2".repeat(64) },
      });
      const { itemize } = await repairRun(home, target);
      expect(
        await refusal(() =>
          itemize({
            pageRef: undefined,
            emailShortcodes: [
              own.cite.emailShortcode,
              other.cite.emailShortcode,
            ],
          }),
        ),
      ).toBe("wrong_target");

      // A different evidence bundle needs its own claim and repair Run.
      const { itemize: itemizeCancelled } = await repairRun(home, target);
      const cancelled = await receive(home, target, {
        mark: "o3",
        text: `Order # ${ORDER}\nOak tray $9.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "o3".repeat(64) },
      });
      await q().insert(orderMailEvent).values({
        orderMailId: cancelled.id,
        event: "cancelled",
        orderId: ORDER,
        sourceKey: "cancel-o3",
      });
      expect(
        await refusal(() =>
          itemizeCancelled({
            pageRef: undefined,
            emailShortcodes: [
              own.cite.emailShortcode,
              cancelled.cite.emailShortcode,
            ],
          }),
        ),
      ).toBe("unclear_evidence");
    });

    it("refuses multi-email itemization for unauthenticated parcels, numberless parcels, or unindexed sibling cancellations", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const confirm = await receive(home, target, {
        mark: "p1",
        text: `Order # ${ORDER}\nPine mug $11.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "p1".repeat(64) },
      });
      const forwardedParcel = await receive(home, target, {
        mark: "p2",
        subject: "Fwd: Shipment delivered",
        text: `Order # ${ORDER}\nOak tray $9.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "p2".repeat(64) },
      });
      const numberlessParcel = await receive(home, target, {
        mark: "p3",
        text: "Delivered item:\nOak tray $9.00\nOrder Total: $20.00",
        stored: { orderKeys: [], mailKeysChecksum: "p3".repeat(64) },
      });
      const validParcel = await receive(home, target, {
        mark: "p4",
        text: `Order # ${ORDER}\nOak tray $9.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "p4".repeat(64) },
      });
      const { itemize } = await repairRun(home, target);

      expect(
        await refusal(() =>
          itemize({
            pageRef: undefined,
            emailShortcodes: [
              confirm.cite.emailShortcode,
              forwardedParcel.cite.emailShortcode,
            ],
          }),
        ),
      ).toBe("wrong_store");

      const { itemize: itemizeNumberless } = await repairRun(home, target);
      expect(
        await refusal(() =>
          itemizeNumberless({
            pageRef: undefined,
            emailShortcodes: [
              confirm.cite.emailShortcode,
              numberlessParcel.cite.emailShortcode,
            ],
          }),
        ),
      ).toBe("unclear_evidence");

      // A sibling email with empty orderKeys but an active cancelled OrderMailEvent
      // for this order number still blocks multi-email itemization.
      const unindexedCancel = await receive(home, target, {
        mark: "p5",
        text: "Your order was cancelled.",
        stored: { orderKeys: [], mailKeysChecksum: "p5".repeat(64) },
      });
      await q().insert(orderMailEvent).values({
        orderMailId: unindexedCancel.id,
        event: "cancelled",
        orderId: ORDER,
        sourceKey: "cancel-p5",
      });
      const { itemize: itemizeUnindexedCancel } = await repairRun(home, target);
      expect(
        await refusal(() =>
          itemizeUnindexedCancel({
            pageRef: undefined,
            emailShortcodes: [
              confirm.cite.emailShortcode,
              validParcel.cite.emailShortcode,
            ],
          }),
        ),
      ).toBe("unclear_evidence");
    });

    it("links previously unlinked offered multi-parcel emails without OrderMailEvents and cleanly unlinks them on undo", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const parcelA = await receive(home, target, {
        mark: "u1",
        linked: false,
        subject: "Shipment 1 of 2",
        receivedAt: new Date(`${DAY}T11:00:00Z`),
        text: `Order # ${ORDER}\nPine mug $11.00\nSales tax $2.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "u1".repeat(64) },
      });
      const parcelB = await receive(home, target, {
        mark: "u2",
        linked: false,
        subject: "Shipment 2 of 2",
        receivedAt: new Date(`${DAY}T15:00:00Z`),
        text: `Order # ${ORDER}\nOak tray $7.00\nSales tax $2.00\nOrder Total: $20.00`,
        stored: { orderKeys: [ORDER], mailKeysChecksum: "u2".repeat(64) },
      });
      const initialLinks = await readEmailPurchaseLinks(
        ctx.db,
        [parcelA.emailId, parcelB.emailId],
        null,
      );
      expect(initialLinks.get(parcelA.emailId) ?? []).toEqual([]);
      expect(initialLinks.get(parcelB.emailId) ?? []).toEqual([]);

      const { itemize } = await repairRun(home, target);
      const before = await stateOf(target.id);
      const multiOrder: Claim = {
        ...claim,
        orderId: ORDER,
        total: 20,
        subtotal: 18,
        lines: [
          {
            title: "Pine mug",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 11,
          },
          {
            title: "Oak tray",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 7,
          },
        ],
        charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
      };
      const read = async () =>
        readingOf({
          orderId: ORDER,
          total: 20,
          subtotal: 18,
          lines: [
            {
              title: "Pine mug",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 11,
              sku: null,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
            {
              title: "Oak tray",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 7,
              sku: null,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
          ],
          charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
        });

      const receipt = applied(
        await itemize(
          {
            pageRef: undefined,
            emailShortcodes: [
              parcelA.cite.emailShortcode,
              parcelB.cite.emailShortcode,
            ],
            order: multiOrder,
          },
          {},
          { read },
        ),
      );
      const linked = await readEmailPurchaseLinks(
        ctx.db,
        [parcelA.emailId, parcelB.emailId],
        null,
      );
      expect(
        (linked.get(parcelA.emailId) ?? []).map((l) => l.purchaseId),
      ).toEqual([target.shortcode]);
      expect(
        (linked.get(parcelB.emailId) ?? []).map((l) => l.purchaseId),
      ).toEqual([target.shortcode]);

      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
      const afterUndo = await readEmailPurchaseLinks(
        ctx.db,
        [parcelA.emailId, parcelB.emailId],
        null,
      );
      expect(afterUndo.get(parcelA.emailId) ?? []).toEqual([]);
      expect(afterUndo.get(parcelB.emailId) ?? []).toEqual([]);
    });

    it.runIf(process.env.CUBBY_BROWSER_SUBSCRIPTION_EVAL === "1")(
      "runs live-model Pi and blind second reader end to end across multi-parcel fulfillment emails and counterexamples",
      async () => {
        const { REPLAY_PEER_MODEL } =
          await import("@cubby/schemas/values/ai/models");
        const { purchaseRepairContextMcpResult } =
          await import("@cubby/schemas/purchase-agent-services");
        const { createToolSearchExtension } =
          await import("@earendil-works/pi-durable/tool-search");
        const { investigateFixture } =
          await import("tooling/ai/browser-investigation");
        const { runSubscriptionStructured } =
          await import("tooling/e2e/subscription-replay");
        const { cubbyMcpExtension } =
          await import("~/domains/purchase-agent/server/service/cubby-mcp");
        const { receiptEndExtension } =
          await import("~/domains/purchase-agent/server/service/receipt-end");
        const { purchaseAgentToolCatalog } =
          await import("~/server/mcp/agent-tool-catalog");
        const { itemizePurchaseRequest } =
          await import("@cubby/schemas/purchase-itemization");
        const { requireActor } = await import("~/server/http/request-context");
        const { createMcpServer } = await import("~/server/mcp/server");
        const { callMcpTool } = await import("~/server/testing/mcp-test-utils");
        const { createTestRequestContext } =
          await import("~/server/testing/request-context");
        const { browserOrderExtractionRequest, linkedReceiptSchema } =
          await import("~/server/ai/policy/prompts/browser-clip");

        const readerMetrics: Array<{
          label: string;
          model: string;
          wallMs: number;
          usage: unknown;
          lines: Array<{
            title: string;
            quantity: number | null;
            amount: number | null;
          }>;
          charges: unknown[];
          answers: unknown;
        }> = [];
        const makeLiveReader =
          (label: string) =>
          async (
            bundle: Parameters<typeof browserOrderExtractionRequest>[0],
          ) => {
            const req = browserOrderExtractionRequest(bundle);
            const prompt = [
              "SYSTEM INSTRUCTIONS:",
              ...(req.systemPrompts ?? []),
              "",
              "USER INPUT:",
              String(req.messages[0]?.content ?? ""),
            ].join("\n");
            const started = Date.now();
            const res = await runSubscriptionStructured({
              synthetic: true,
              model: REPLAY_PEER_MODEL,
              effort: "low",
              schema: linkedReceiptSchema,
              prompt,
            });
            readerMetrics.push({
              label,
              model: res.model,
              wallMs: Date.now() - started,
              usage: res.measurement,
              lines: res.value.lines.map((l) => ({
                title: l.title,
                quantity: l.quantity,
                amount: l.amount,
              })),
              charges: res.value.charges,
              answers: res.value.answers,
            });
            return { order: res.value, model: res.model };
          };

        // 1. Positive end-to-end Pi + real blind second reader on 4-email multi-parcel order
        const home = await household();
        const target = await bankPurchase(home, {
          orderId: ORDER,
          amount: 35.1,
        });
        const confirm = await receive(home, target, {
          mark: "a",
          subject: "Thanks for your order",
          receivedAt: new Date(`${DAY}T10:00:00Z`),
          text: [
            `Order # ${ORDER}`,
            `Order date: ${DAY}`,
            `We're on it! We'll let you know when your items ship.`,
            `Order total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: { orderKeys: [ORDER], mailKeysChecksum: "a".repeat(64) },
        });
        await receive(home, target, {
          mark: "b",
          subject: "Part of your order is on the way",
          receivedAt: new Date(`${DAY}T15:05:00Z`),
          text: [
            `Order # ${ORDER}`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item shipped`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
          ].join("\n"),
          stored: { orderKeys: [ORDER], mailKeysChecksum: "b".repeat(64) },
        });
        await receive(home, target, {
          mark: "c",
          subject: "Some of your items were delivered at 3:18 pm",
          receivedAt: new Date("2026-02-04T23:18:00Z"),
          text: [
            `Order # ${ORDER}`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item delivered`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: { orderKeys: [ORDER], mailKeysChecksum: "c".repeat(64) },
        });
        const deliv2 = await receive(home, target, {
          mark: "d",
          subject: "Some of your items were delivered at 5:42 pm",
          receivedAt: new Date("2026-02-06T01:42:00Z"),
          text: [
            `Order # ${ORDER}`,
            `Carrier: UPS | Tracking: 1Z999AA10123456784`,
            `1 item delivered`,
            `Linen Dish Towels, 4 Pack`,
            `$8.75/EA | Qty: 1 | $8.75`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: { orderKeys: [ORDER], mailKeysChecksum: "d".repeat(64) },
        });

        const { run, itemize } = await repairRun(home, target);
        const before = await stateOf(target.id);
        const mcpServer = createMcpServer();
        const mcpReqCtx = requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        );
        const generation = run.dispatchEventId!;
        const liveReader = makeLiveReader("pi_e2e_4_email_multi_parcel");
        let appliedReceiptRef: string | null = null;
        let usedEmailShortcodes: string[] | null = null;
        let proposalSaved = false;

        const invokedCalls: Array<{
          tool: string;
          action: string;
          isError: boolean;
          preview: string;
        }> = [];
        const invoke = (async (tool: string, args: Record<string, unknown>) => {
          const action = String(args["action"] ?? "");
          const input = (args["input"] ?? {}) as Record<string, unknown>;
          const record = (res: {
            content: Array<{ type: "text"; text: string }>;
            structuredContent?: unknown;
            isError: boolean;
          }) => {
            invokedCalls.push({
              tool,
              action,
              isError: res.isError,
              preview: (res.content[0]?.text ?? "").slice(0, 180),
            });
            return res;
          };
          try {
            if (action === "describe") {
              const described = await callMcpTool(
                mcpServer,
                tool,
                { action: "describe", input },
                mcpReqCtx,
              );
              return record({
                content: described.content as Array<{
                  type: "text";
                  text: string;
                }>,
                structuredContent: described.structuredContent,
                isError: Boolean(described.isError),
              });
            }
            if (tool === "run_read" && action === "repair_context") {
              const context = await loadPurchaseRepairContext(ctx.db, run.id);
              const structuredContent = purchaseRepairContextMcpResult.parse({
                ...context,
                initialUrl: null,
                purchase: context.purchase
                  ? { ...context.purchase, orderUrl: null }
                  : null,
              });
              return record({
                content: [
                  { type: "text", text: JSON.stringify(structuredContent) },
                ],
                structuredContent,
                isError: false,
              });
            }
            if (tool === "run_read" && action === "repair_receipt") {
              const structuredContent = await readReceipt(
                run,
                parseShortcodeFor("email", String(input["emailShortcode"])),
              );
              return record({
                content: [
                  { type: "text", text: JSON.stringify(structuredContent) },
                ],
                structuredContent,
                isError: false,
              });
            }
            if (tool === "run" && action === "itemize_purchase") {
              const parsed = itemizePurchaseRequest.safeParse(input);
              if (!parsed.success) {
                return record({
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        error: "INVALID_INPUT",
                        issues: parsed.error.issues,
                        next: "Call describe with input.actions ['itemize_purchase'] for the full contract, then retry.",
                      }),
                    },
                  ],
                  isError: true,
                });
              }
              if (parsed.data.emailShortcodes)
                usedEmailShortcodes = [...parsed.data.emailShortcodes];
              const res = await itemize(
                {
                  ...parsed.data,
                  pageRef: undefined,
                },
                {},
                { read: liveReader },
              );
              if (res.status === "applied") appliedReceiptRef = res.receiptRef;
              return record({
                content: [{ type: "text", text: JSON.stringify(res) }],
                structuredContent: res,
                isError: false,
              });
            }
            return record({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: `Unsupported ${tool}.${action}`,
                  }),
                },
              ],
              isError: true,
            });
          } catch (error) {
            return record({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error:
                      error instanceof Error ? error.message : String(error),
                  }),
                },
              ],
              isError: true,
            });
          }
        }) as unknown as Parameters<typeof cubbyMcpExtension>[1];

        // Sanity-check receipt reading before starting Pi.
        expect(
          (await readReceipt(run, confirm.cite.emailShortcode)).emailShortcode,
        ).toBe(confirm.cite.emailShortcode);

        const investigation = await investigateFixture(
          "multi-parcel partial-fulfillment mail itemization",
          [],
          "Itemize this purchase from its linked order and partial-fulfillment emails.",
          async () => {
            const context = await loadPurchaseRepairContext(ctx.db, run.id);
            return purchaseRepairContextMcpResult.parse({
              ...context,
              initialUrl: null,
              purchase: context.purchase
                ? { ...context.purchase, orderUrl: null }
                : null,
            });
          },
          undefined,
          {
            saveBrowserRepairProposal: async () => {
              proposalSaved = true;
              return { proposalId: "PRO-UNUSED", status: "findings_only" };
            },
          },
          null,
          {
            codeMode: false,
            install: (registry) => {
              registry.install(
                cubbyMcpExtension(
                  purchaseAgentToolCatalog("purchase_repair"),
                  invoke,
                  async () => generation,
                  run.id,
                  false,
                ),
              );
              registry.install(createToolSearchExtension());
              registry.install(receiptEndExtension);
            },
          },
        );

        expect(investigation.requests).toEqual([]);
        expect(usedEmailShortcodes).not.toBeNull();
        expect(usedEmailShortcodes!.length).toBeGreaterThanOrEqual(2);
        expect(usedEmailShortcodes).toContain(deliv2.cite.emailShortcode);
        expect(
          invokedCalls.some(
            (c) => c.action === "itemize_purchase" && !c.isError,
          ),
        ).toBe(true);
        expect(appliedReceiptRef).not.toBeNull();
        expect(proposalSaved).toBe(false);
        expect(await lines(target.id)).toMatchObject([
          {
            name: "Birch Cutting Board, 12x16 in",
            cost: moneyToMinor(23.5),
          },
          { name: "Linen Dish Towels, 4 Pack", cost: moneyToMinor(8.75) },
          { name: expect.stringMatching(/tax/i), cost: moneyToMinor(2.85) },
        ]);

        await undo(target.id, appliedReceiptRef!);
        expect(await stateOf(target.id)).toEqual(before);

        // 1b. Explicit 4-email shipped+delivered overlap check through the real
        // blind second reader (all 4 messages combined, including overlapping
        // shipped + delivered notices for parcel 1 and 3 repeated tax totals).
        const targetFour = await bankPurchase(home, {
          orderId: "SYN-FOUR-9102",
          amount: 35.1,
        });
        const f1 = await receive(home, targetFour, {
          mark: "8",
          subject: "Thanks for your order",
          receivedAt: new Date(`${DAY}T10:00:00Z`),
          text: [
            `Order # SYN-FOUR-9102`,
            `Order date: ${DAY}`,
            `Order total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-FOUR-9102"],
            mailKeysChecksum: "8".repeat(64),
          },
        });
        const f2 = await receive(home, targetFour, {
          mark: "9",
          subject: "Part of your order is on the way",
          receivedAt: new Date(`${DAY}T15:05:00Z`),
          text: [
            `Order # SYN-FOUR-9102`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item shipped`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-FOUR-9102"],
            mailKeysChecksum: "9".repeat(64),
          },
        });
        const f3 = await receive(home, targetFour, {
          mark: "e",
          subject: "Some of your items were delivered at 3:18 pm",
          receivedAt: new Date("2026-02-04T23:18:00Z"),
          text: [
            `Order # SYN-FOUR-9102`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item delivered`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-FOUR-9102"],
            mailKeysChecksum: "e".repeat(64),
          },
        });
        const f4 = await receive(home, targetFour, {
          mark: "f",
          subject: "Some of your items were delivered at 5:42 pm",
          receivedAt: new Date("2026-02-06T01:42:00Z"),
          text: [
            `Order # SYN-FOUR-9102`,
            `Carrier: UPS | Tracking: 1Z999AA10123456784`,
            `1 item delivered`,
            `Linen Dish Towels, 4 Pack`,
            `$8.75/EA | Qty: 1 | $8.75`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-FOUR-9102"],
            mailKeysChecksum: "f".repeat(64),
          },
        });
        const fourRun = await repairRun(home, targetFour);
        const fourReceipt = applied(
          await fourRun.itemize(
            {
              pageRef: undefined,
              emailShortcodes: [
                f1.cite.emailShortcode,
                f2.cite.emailShortcode,
                f3.cite.emailShortcode,
                f4.cite.emailShortcode,
              ],
              order: {
                ...claim,
                orderId: "SYN-FOUR-9102",
                orderedAt: DAY,
                total: 35.1,
                subtotal: 32.25,
                lines: [
                  {
                    title: "Birch Cutting Board, 12x16 in",
                    quantity: 1,
                    unit: null,
                    unitPrice: null,
                    amount: 23.5,
                  },
                  {
                    title: "Linen Dish Towels, 4 Pack",
                    quantity: 1,
                    unit: null,
                    unitPrice: null,
                    amount: 8.75,
                  },
                ],
                charges: [{ kind: "tax", label: "Taxes", amount: 2.85 }],
              },
            },
            {},
            { read: makeLiveReader("four_email_shipped_delivered_overlap") },
          ),
        );
        expect(fourReceipt.status).toBe("applied");

        // 2. Counterexample: even if a caller fabricates a balanced missing item
        // on a 3-email subset (confirm + ship1 + deliv1, parcel 2 absent),
        // deterministic `claim_mismatch` refuses it before spending model tokens,
        // and the real blind second reader also extracts only the 1 printed item
        // without inventing the missing parcel (`listsEveryItem: "no"`).
        const targetMissing = await bankPurchase(home, {
          orderId: "SYN-MISS-7701",
          amount: 35.1,
        });
        const mConfirm = await receive(home, targetMissing, {
          mark: "5",
          subject: "Thanks for your order",
          receivedAt: new Date(`${DAY}T10:00:00Z`),
          text: [
            `Order # SYN-MISS-7701`,
            `Order date: ${DAY}`,
            `We're on it! We'll let you know when your items ship.`,
            `Order total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-MISS-7701"],
            mailKeysChecksum: "5".repeat(64),
          },
        });
        const mShip1 = await receive(home, targetMissing, {
          mark: "6",
          subject: "Part of your order is on the way",
          receivedAt: new Date(`${DAY}T15:05:00Z`),
          text: [
            `Order # SYN-MISS-7701`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item shipped`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-MISS-7701"],
            mailKeysChecksum: "6".repeat(64),
          },
        });
        const mDeliv1 = await receive(home, targetMissing, {
          mark: "7",
          subject: "Some of your items were delivered at 3:18 pm",
          receivedAt: new Date("2026-02-04T23:18:00Z"),
          text: [
            `Order # SYN-MISS-7701`,
            `Carrier: FedEx | Tracking: 771122334455`,
            `1 item delivered`,
            `Birch Cutting Board, 12x16 in`,
            `$23.50/EA | Qty: 1 | $23.50`,
            `Order summary`,
            `Subtotal: $32.25`,
            `Free shipping, no order minimum: $7.50 $0.00`,
            `Taxes: $2.85`,
            `Total: $35.10`,
            `Payment method: Card ending in 4242`,
          ].join("\n"),
          stored: {
            orderKeys: ["SYN-MISS-7701"],
            mailKeysChecksum: "7".repeat(64),
          },
        });
        const missingRun = await repairRun(home, targetMissing);
        const missingOutcome = await missingRun.itemize(
          {
            pageRef: undefined,
            emailShortcodes: [
              mConfirm.cite.emailShortcode,
              mShip1.cite.emailShortcode,
              mDeliv1.cite.emailShortcode,
            ],
            order: {
              ...claim,
              orderId: "SYN-MISS-7701",
              orderedAt: DAY,
              total: 35.1,
              subtotal: 32.25,
              lines: [
                {
                  title: "Birch Cutting Board, 12x16 in",
                  quantity: 1,
                  unit: null,
                  unitPrice: null,
                  amount: 23.5,
                },
                {
                  title: "Fabricated missing parcel item",
                  quantity: 1,
                  unit: null,
                  unitPrice: null,
                  amount: 8.75,
                },
              ],
              charges: [{ kind: "tax", label: "Taxes", amount: 2.85 }],
            },
          },
          {},
          { read: makeLiveReader("missing_parcel_no_invention") },
        );
        expect(missingOutcome).toMatchObject({
          status: "refused",
          reason: "claim_mismatch",
        });
        // Also invoke the real blind second reader directly on the 3-email
        // missing-parcel bundle to prove it extracts only the 1 printed item
        // without inventing the missing parcel (`listsEveryItem: "no"`).
        const missingRead = await makeLiveReader("missing_parcel_no_invention")(
          {
            pageUrl: "mailto:orders@store.example",
            title: "3 order emails",
            mail: true,
            multiMail: true,
            questions: true,
            tables: "",
            compactText: [
              `--- Email 1 of 3 (Subject: Thanks for your order | Received: ${DAY}T10:00:00Z) ---`,
              `Order # SYN-MISS-7701`,
              `Order date: ${DAY}`,
              `We're on it! We'll let you know when your items ship.`,
              `Order total: $35.10`,
              `Payment method: Card ending in 4242`,
              ``,
              `--- Email 2 of 3 (Subject: Part of your order is on the way | Received: ${DAY}T15:05:00Z) ---`,
              `Order # SYN-MISS-7701`,
              `Carrier: FedEx | Tracking: 771122334455`,
              `1 item shipped`,
              `Birch Cutting Board, 12x16 in`,
              `$23.50/EA | Qty: 1 | $23.50`,
              `Order summary`,
              `Subtotal: $32.25`,
              `Free shipping, no order minimum: $7.50 $0.00`,
              `Taxes: $2.85`,
              `Total: $35.10`,
              ``,
              `--- Email 3 of 3 (Subject: Some of your items were delivered at 3:18 pm | Received: 2026-02-04T23:18:00Z) ---`,
              `Order # SYN-MISS-7701`,
              `Carrier: FedEx | Tracking: 771122334455`,
              `1 item delivered`,
              `Birch Cutting Board, 12x16 in`,
              `$23.50/EA | Qty: 1 | $23.50`,
              `Order summary`,
              `Subtotal: $32.25`,
              `Free shipping, no order minimum: $7.50 $0.00`,
              `Taxes: $2.85`,
              `Total: $35.10`,
              `Payment method: Card ending in 4242`,
            ].join("\n"),
          },
        );
        expect(missingRead.order.lines).toHaveLength(1);
        expect(missingRead.order.answers).toMatchObject({
          listsEveryItem: "no",
        });

        // 3. Genuine repeated item across two distinct shipments preserves both lines
        const targetRepeat = await bankPurchase(home, {
          orderId: "SYN-REPEAT-4410",
          date: "2026-09-01",
          amount: 21.5,
        });
        const rConfirm = await receive(home, targetRepeat, {
          mark: "1",
          subject: "Thanks for your order",
          receivedAt: new Date("2026-09-01T10:00:00Z"),
          text: `Order # SYN-REPEAT-4410\nOrder date: 2026-09-01\nOrder total: $21.50\nPayment method: Card ending in 4242`,
          stored: {
            orderKeys: ["SYN-REPEAT-4410"],
            mailKeysChecksum: "1".repeat(64),
          },
        });
        const rShip1 = await receive(home, targetRepeat, {
          mark: "2",
          subject: "Part of your order is on the way",
          receivedAt: new Date("2026-09-02T09:00:00Z"),
          text: `Order # SYN-REPEAT-4410\nShipment 1 of 2 | Tracking: 1Z999AA10100000001\nPine Ceramic Mug | Qty: 1 | $10.00\nOrder summary: Subtotal $20.00 | Taxes $1.50 | Total $21.50`,
          stored: {
            orderKeys: ["SYN-REPEAT-4410"],
            mailKeysChecksum: "2".repeat(64),
          },
        });
        const rShip2 = await receive(home, targetRepeat, {
          mark: "3",
          subject: "The rest of your order is on the way",
          receivedAt: new Date("2026-09-03T11:00:00Z"),
          text: `Order # SYN-REPEAT-4410\nShipment 2 of 2 | Tracking: 1Z999AA10200000002\nPine Ceramic Mug | Qty: 1 | $10.00\nOrder summary: Subtotal $20.00 | Taxes $1.50 | Total $21.50`,
          stored: {
            orderKeys: ["SYN-REPEAT-4410"],
            mailKeysChecksum: "3".repeat(64),
          },
        });
        const repeatRun = await repairRun(home, targetRepeat);
        const repeatReceipt = applied(
          await repeatRun.itemize(
            {
              pageRef: undefined,
              emailShortcodes: [
                rConfirm.cite.emailShortcode,
                rShip1.cite.emailShortcode,
                rShip2.cite.emailShortcode,
              ],
              order: {
                ...claim,
                orderId: "SYN-REPEAT-4410",
                orderedAt: "2026-09-01",
                total: 21.5,
                subtotal: 20,
                lines: [
                  {
                    title: "Pine Ceramic Mug",
                    quantity: 1,
                    unit: null,
                    unitPrice: null,
                    amount: 10,
                  },
                  {
                    title: "Pine Ceramic Mug",
                    quantity: 1,
                    unit: null,
                    unitPrice: null,
                    amount: 10,
                  },
                ],
                charges: [{ kind: "tax", label: "Taxes", amount: 1.5 }],
              },
            },
            {},
            { read: makeLiveReader("genuine_repeated_two_shipments") },
          ),
        );
        expect(repeatReceipt.status).toBe("applied");
        expect(await lines(targetRepeat.id)).toMatchObject([
          { name: "Pine Ceramic Mug", cost: moneyToMinor(10) },
          { name: "Pine Ceramic Mug", cost: moneyToMinor(10) },
          { name: expect.stringMatching(/tax/i), cost: moneyToMinor(1.5) },
        ]);

        console.log(
          JSON.stringify(
            {
              kind: "multi-parcel-live-eval-summary",
              usedEmailShortcodesCount: usedEmailShortcodes!.length,
              selections: investigation.selections,
              readerMetrics,
            },
            null,
            2,
          ),
        );
      },
      240_000,
    );
  });
});
