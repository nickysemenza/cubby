import {
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import type {
  SaveProductCoverRequest,
  SaveProductCoverResult,
} from "@cubby/schemas/repair-writes";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import {
  createOrReuseAttachedImage,
  createPendingImageRecord,
} from "~/domains/image/server/repo/image";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { resolveProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import { reconcileSettledRun } from "~/domains/purchase-import/server/operations/run-review";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import * as mediaStore from "~/server/clients/s3";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  entityExternalId,
  expense,
  externalSource,
  image,
  product,
  purchase,
  run,
  vendor as vendorTable,
} from "~/server/db/schema";

import { readRunAsks } from "../repo/repair-ask";
import { readRunRepairWrites } from "../repo/repair-writes";
import { answerRepairQuestion } from "./answer-repair-question";
import {
  loadPurchaseRepairContext,
  readBrowserRunStatusForGrant,
} from "./browser-repair";
import {
  HOST,
  type Household,
  type Item,
  itemizePurchaseFixture,
  ORDER,
  productLinkFixture,
} from "./itemize-purchase.fixtures";
import { saveProductCover } from "./save-product-cover";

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
    undoWrite,
    applied,
    refusal,
    untilBlocked,
  } = itemizePurchaseFixture(ctx);

  describe("linking items to Products", () => {
    const {
      LISTING,
      listed,
      orderPage,
      GOODS,
      goodsOf,
      goods,
      itemized,
      stocked,
      storeBeside,
      keepAddress,
      reasons,
      newMug,
      mugRow,
      readAgain,
    } = productLinkFixture(ctx);

    describe("asking the member", () => {
      const TRAY = GOODS[1][2];
      const OUTLET = "https://outlet.example/oak-tray";
      const questions = async ({ party }: Pick<Household, "party">) =>
        (await readNeedsYouQuestions(ctx.db, { memberPartyId: party.id }))
          .items as Extract<
          NeedsYouQuestionWire,
          { kind: "triage_decision" }
        >[];
      const choiceOf = (
        question: Awaited<ReturnType<typeof questions>>[number] | undefined,
        title: string,
        label: string,
      ) =>
        question!
          .parts!.find((part) => part.title === title)!
          .choices.find((choice) => choice.label === label)!.id;
      const answer = (
        { party }: Pick<Household, "party">,
        questionId: string,
        ids: string[],
      ) =>
        answerNeedsYouQuestion(
          ctx.db,
          ctx.actor,
          { questionId, actionId: ids[0]! },
          {
            memberPartyId: party.id,
            answer: (tx, row) => answerRepairQuestion(tx, ctx.actor, row, ids),
          },
        );
      const linkOf = async (code: string) => {
        const [row] = await q()
          .select({ product: product.shortcode })
          .from(expense)
          .leftJoin(product, eq(product.id, expense.productId))
          .where(eq(expense.shortcode, code));
        return row!.product;
      };
      /** The page the Run read shows something else now. */
      const reread = (
        { id }: { id: RunId },
        seen: Partial<BrowserCommandObservation>,
      ) =>
        q()
          .update(browserAgentCommand)
          .set({
            observation: sql`${browserAgentCommand.observation} || ${JSON.stringify(seen)}::jsonb`,
          })
          .where(eq(browserAgentCommand.runId, id));
      const over = ({ run: { id } }: Pick<Item, "run">) =>
        q().update(run).set({ status: "completed" }).where(eq(run.id, id));
      /** Two items a Run could not decide: a mug whose listing one Product
       * has, and a tray that shares a Product's name. */
      async function unsure() {
        const item = await itemized(["Pine mug", "Oak tray"], {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        const listedMug = await stocked(item.home, "Blue mug", {
          seen: LISTING,
        });
        const namesake = await stocked(item.home, "Oak tray");
        const [known] = await q()
          .select({ id: product.id })
          .from(product)
          .where(eq(product.shortcode, namesake));
        const elsewhere = await insert(ctx.db, "vendor", {
          name: "Synthetic outlet",
        });
        await q().insert(browserProductEvidence).values({
          ledgerPartyId: item.home.party.id,
          vendorId: elsewhere.id,
          productId: known!.id,
          url: OUTLET,
        });
        const [mug, tray] = item.codes;
        const asked = [
          { expenseShortcode: mug!, choices: [newMug] },
          { expenseShortcode: tray!, choices: [newMug] },
        ];
        expect(reasons(await item.link(asked))).toEqual([
          "needs_choice",
          "needs_choice",
        ]);
        return { ...item, asked, listedMug, namesake, mug: mug!, tray: tray! };
      }

      it("asks once for several items, and saves the answers together", async () => {
        const item = await unsure();
        const { home, target, mug, tray, listedMug, namesake } = item;
        await item.link(item.asked, "again");
        const [question, another] = await questions(home);
        expect(another).toBeUndefined();
        expect(question).toMatchObject({
          prompt: "Cubby could not decide 2 things about this purchase",
          primaryRef: { entity: "purchase", id: target.shortcode },
          parts: [
            {
              title: "Pine mug",
              reason: "Blue mug already has this item's listing.",
              choices: [
                { label: "Use Blue mug", product: { id: listedMug } },
                { label: "Add it as a new Product" },
                { label: "Leave it without a Product" },
              ],
            },
            {
              title: "Oak tray",
              reason: "There is already a Product with this name.",
              choices: [
                { label: "Use Oak tray", product: { id: namesake } },
                { label: "Add it as a new Product" },
                { label: "Leave it without a Product" },
              ],
            },
          ],
        });
        const guest = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Synthetic housemate",
        });
        expect(await questions({ party: guest })).toEqual([]);

        // The Run does not wait for the answers.
        await over(item);
        const result = await answer(home, question!.id, [
          choiceOf(question, "Pine mug", "Use Blue mug"),
          choiceOf(question, "Oak tray", "Use Oak tray"),
        ]);
        expect(result.notice).toBe("Saved 2 answers.");
        expect(await linkOf(mug)).toBe(listedMug);
        expect(await linkOf(tray)).toBe(namesake);
        expect(await questions(home)).toEqual([]);

        // The answer taught the tray's listing. Its undo takes that back.
        const trayListings = () =>
          q().$count(
            browserProductEvidence,
            eq(browserProductEvidence.url, TRAY),
          );
        expect(await trayListings()).toBe(1);
        const next = await itemized(["Oak tray"], {
          home,
          orderId: "TEST-1002",
        });
        const again = [
          { expenseShortcode: next.code, choices: [{ existing: namesake }] },
        ];
        expect(reasons(await next.link(again))).toEqual(["applied"]);
        const writes = await readRunRepairWrites(ctx.db, item.run.id);
        expect(writes).toHaveLength(2);
        for (const { receiptRef } of writes)
          await undoWrite(home, target.id, receiptRef);
        expect(await trayListings()).toBe(0);
        expect(await linkOf(mug)).toBeNull();
        expect(await linkOf(tray)).toBeNull();
      });

      it.each([
        ["saved", "agent_transient", false, "completed", null, true],
        ["saved", "agent_failed", false, "failed", "agent_failed", false],
        [
          "saved",
          "agent_transient",
          true,
          "paused_auth",
          "execution_limit",
          false,
        ],
        ["asked", "agent_transient", false, "failed", "agent_transient", false],
        ["idle", "agent_transient", false, "failed", "agent_transient", false],
      ] as const)(
        "settles a Run that %s when its last model turn ends %s (unfunded: %s): %s",
        async (left, failureCode, unfunded, status, code, early) => {
          const item =
            left === "asked" ? await unsure() : await itemized(["Pine mug"]);
          const saved = left === "saved";
          const linked = saved
            ? await item.link([
                { expenseShortcode: item.code, choices: [newMug] },
              ])
            : null;
          expect(linked && reasons(linked)).toEqual(saved ? ["applied"] : null);
          const detail = "Synthetic model overload";
          await reconcileSettledRun(ctx.db, {
            runId: item.run.id,
            operationId: "settled",
            generation: item.run.dispatchEventId,
            failure: { failureCode, detail },
            fundingUnavailable: unfunded,
          });
          const [ended] = await q()
            .select()
            .from(run)
            .where(eq(run.id, item.run.id));
          expect(ended).toMatchObject({
            status,
            dispatchError: expect.stringContaining(detail),
            failureCode: code,
          });
          // Capture must not say that Cubby finished the page.
          const chrome = await readBrowserRunStatusForGrant(
            ctx.db,
            fromPartial({
              member: {
                userId: ctx.actor.userId,
                ledgerPartyId: item.run.ledgerPartyId!,
              },
            }),
            item.run.shortcode,
          );
          expect(chrome?.status).toBe(unfunded ? "running" : "failed");
          expect(
            chrome?.summary?.startsWith("Pi stopped before it finished") ??
              false,
          ).toBe(early);
        },
      );

      it("completes a Run that asked something but gave no summary", async () => {
        const settle = (active: Item["run"], detail?: string) =>
          reconcileSettledRun(ctx.db, {
            runId: active.id,
            operationId: "settled",
            generation: active.dispatchEventId,
            ...(detail && { detail }),
          });
        const asked = await unsure();
        // Neither an answer nor another Run changes what this one asked.
        const [question] = await questions(asked.home);
        await answer(asked.home, question!.id, [
          choiceOf(question, "Pine mug", "Leave it without a Product"),
        ]);
        const again = await repairRun(asked.home, asked.target, {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        expect(reasons(await again.link(asked.asked))).toEqual([
          "held",
          "needs_choice",
        ]);
        const titles = async ({ id }: { id: RunId }) =>
          (await readRunAsks(ctx.db, id)).map(({ title }) => title).sort();
        expect(await titles(asked.run)).toEqual(["Oak tray", "Pine mug"]);
        expect(await titles(again.run)).toEqual(["Oak tray"]);
        expect(await settle(asked.run)).toMatchObject({ status: "completed" });

        const { home } = asked;
        const linked = await itemized(["Pine mug"], {
          home,
          orderId: "TEST-1002",
        });
        expect(
          reasons(
            await linked.link([
              { expenseShortcode: linked.code, choices: [newMug] },
            ]),
          ),
        ).toEqual(["needs_choice"]);
        // Nothing here ended by itself.
        expect(await settle(linked.run, "Page allowance used")).toMatchObject({
          status: "failed",
        });

        const idle = await itemized(["Pine mug"], {
          home,
          orderId: "TEST-1003",
        });
        expect(await settle(idle.run)).toMatchObject({ status: "failed" });
      });

      it.each([
        ["Pine mug", "Desk lamp", false],
        ["Pine mug 12 oz", "Desk lamp 12 oz", false],
        ["Pine mug 2 packs", "Desk lamp 2 packs", false],
        ["Pine mug, 300 milliliters", "Desk lamp, 300 milliliters", false],
        [
          "Pine mug, 2 boxes of 6 pieces",
          "Desk lamp, 2 boxes of 6 pieces",
          false,
        ],
        ["Pine mugs 2 packs", "Boxed pine mug", true],
        [
          "Fernhollow Naturals Chicken & Maple Breakfast Sausage Patties, 16 OZ",
          "Fernhollow Farms Maple Chicken Breakfast Sausage Patties, 16 oz",
          true,
        ],
        [
          "Almond Gale Dairy Free Almondmilk, Unsweetened Original, 32 FL OZ",
          "Teal Lantern Almond Milk, Original Unsweetened, 32 fl oz",
          true,
        ],
      ])("weighs the listing of %s on %s", async (title, name, links) => {
        const { home, code, link } = await itemized([title], {
          page: orderPage(title, { links: [listed(LISTING, title)] }),
        });
        const existing = await stocked(home, name, { seen: LISTING });
        const asked = [{ expenseShortcode: code, choices: [{ existing }] }];
        expect(reasons(await link(asked))).toEqual([
          links ? "applied" : "needs_choice",
        ]);
        const [question] = await questions(home);
        expect(question?.parts?.[0]?.reason).toBe(
          links
            ? undefined
            : `${name} has this item's listing, but their names share no word.`,
        );
      });

      it("says why when the page shows another size", async () => {
        const { home, code, link } = await itemized(["Pine mug"], {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz", {
            links: [listed()],
          }),
        });
        const known = await stocked(home, "Pine mug 8 oz", { seen: LISTING });
        const choices = [{ existing: known }];
        await link([{ expenseShortcode: code, choices }]);
        const [question] = await questions(home);
        expect(question).toMatchObject({
          prompt: "Which Product is \u201CPine mug\u201D?",
          parts: [
            {
              reason:
                "Near this item, the page shows another size than Pine mug 8 oz has.",
              choices: [{ label: "Use Pine mug 8 oz" }, {}, {}],
            },
          ],
        });
        expect(question!.actions.map(({ label }) => label)).toEqual(
          question!.parts![0]!.choices.map(({ label }) => label),
        );
      });

      it("saves nothing when one item changed, and names it", async () => {
        const { home, mug, tray, listedMug, namesake } = await unsure();
        const [question] = await questions(home);
        const mugAnswer = choiceOf(question, "Pine mug", "Use Blue mug");
        const trayAnswer = choiceOf(question, "Oak tray", "Use Oak tray");
        await updateExpense(ctx.db, mug, { productId: namesake }, ctx.actor);
        const both = [mugAnswer, trayAnswer];
        await expect(answer(home, question!.id, both)).rejects.toThrow(
          "Nothing was saved. \u201CPine mug\u201D changed since you opened this.",
        );
        expect(await linkOf(tray)).toBeNull();
        // The question now asks about the other item, under the same answers.
        const [left] = await questions(home);
        expect(left).toMatchObject({
          id: question!.id,
          parts: [{ title: "Oak tray" }],
        });
        await answer(home, left!.id, [trayAnswer]);
        expect(await linkOf(tray)).toBe(namesake);
        expect(await linkOf(mug)).not.toBe(listedMug);
        expect(await questions(home)).toEqual([]);
      });

      it("keeps the rest open, and remembers an item left alone", async () => {
        const item = await unsure();
        const { home, mug, asked, link, run: active } = item;
        const [question] = await questions(home);
        const leave = (title: string) =>
          choiceOf(question, title, "Leave it without a Product");
        await answer(home, question!.id, [leave("Pine mug")]);
        const titles = async () =>
          (await questions(home)).flatMap(({ id, parts }) =>
            parts!.map(({ title }) => [id, title]),
          );
        expect(await titles()).toEqual([[question!.id, "Oak tray"]]);
        expect(reasons(await link(asked, "again"))).toEqual([
          "held",
          "needs_choice",
        ]);
        expect(await titles()).toEqual([[question!.id, "Oak tray"]]);
        await answer(home, question!.id, [leave("Oak tray")]);
        await link(asked, "third");
        expect(await titles()).toEqual([]);
        expect(await linkOf(mug)).toBeNull();

        // What the store suggests is not new evidence. Another listing is.
        await reread(
          active,
          orderPage(
            "Pine mug 8 oz\nPine mug 16 oz\nOak tray\nPine mug rack 32 oz",
          ),
        );
        await link(asked, "fourth");
        expect(await titles()).toEqual([]);
        // Nor is what the catalog has by now, or a code a suggestion prints.
        await stocked(home, "Pine mug");
        await stocked(home, "Red jar", { sku: "JAR-55" });
        await reread(
          active,
          orderPage(
            "Pine mug 8 oz\nPine mug 16 oz\nSKU JAR-55\nOak tray\nJar SKU JAR-55",
          ),
        );
        await link(asked, "catalog");
        expect(await titles()).toEqual([]);
        await reread(active, {
          links: [listed(`${LISTING}-2`), goods.links[1]!],
        });
        await link(asked, "fifth");
        expect((await titles()).map(([, title]) => title)).toEqual([
          "Pine mug",
        ]);
      });

      type Unsure = Awaited<ReturnType<typeof unsure>>;
      const CHANGES: [string, (item: Unsure) => Promise<unknown>][] = [
        [
          "its Product is renamed",
          ({ namesake }) =>
            q()
              .update(product)
              .set({ name: "Oak tray!" })
              .where(eq(product.shortcode, namesake)),
        ],
        [
          "its Product gets another model",
          ({ namesake }) =>
            q()
              .update(product)
              .set({ model: "T-2" })
              .where(eq(product.shortcode, namesake)),
        ],
        [
          "its Product gets another color",
          ({ namesake }) =>
            q()
              .update(product)
              .set({ color: "Blue" })
              .where(eq(product.shortcode, namesake)),
        ],
        [
          "its Product gets another brand",
          async ({ namesake }) => {
            const { id } = await insert(ctx.db, "vendor", {
              name: "Synthetic maker",
            });
            await q()
              .update(product)
              .set({ brandId: id })
              .where(eq(product.shortcode, namesake));
          },
        ],
        [
          "its Product's other listing changes",
          () =>
            q()
              .update(browserProductEvidence)
              .set({ sku: "TRAY-2" })
              .where(eq(browserProductEvidence.url, OUTLET)),
        ],
        [
          "the item has another link",
          ({ tray }) =>
            q()
              .update(expense)
              .set({ url: `${TRAY}-2` })
              .where(eq(expense.shortcode, tray)),
        ],
        [
          "the item has another date",
          ({ tray }) =>
            q()
              .update(expense)
              .set({ date: "2026-02-04" })
              .where(eq(expense.shortcode, tray)),
        ],
        [
          "the purchase has another total",
          ({ target }) =>
            q()
              .update(purchase)
              .set({ statedTotal: 1001n })
              .where(eq(purchase.id, target.id)),
        ],
        [
          "its Product gets another code",
          async ({ home, namesake }) => {
            const [item] = await q()
              .select({ id: product.id })
              .from(product)
              .where(eq(product.shortcode, namesake));
            await q()
              .insert(entityExternalId)
              .values({
                entityKind: "product",
                entityId: item!.id,
                source: await resolveProductIdentifierSource(ctx.db, {
                  vendorId: home.vendor.id,
                }),
                kind: "retailer_sku",
                externalId: "TRAY-9",
                isPrimary: true,
              });
          },
        ],
        [
          "the item is renamed",
          ({ tray }) =>
            q()
              .update(expense)
              .set({ name: "Oak tray." })
              .where(eq(expense.shortcode, tray)),
        ],
        [
          "the item costs something else",
          ({ tray }) =>
            q()
              .update(expense)
              .set({ cost: 501n })
              .where(eq(expense.shortcode, tray)),
        ],
        [
          "the purchase has another date",
          ({ target }) =>
            q()
              .update(purchase)
              .set({ date: "2026-02-04" })
              .where(eq(purchase.id, target.id)),
        ],
        [
          "the page has another address",
          ({ run: active }) =>
            reread(active, { finalUrl: `https://${HOST}/another/1001` }),
        ],
        [
          "a second read contradicts the page",
          ({ run: active }) =>
            readAgain(active, {
              links: [listed(`https://${HOST}/items/other`, "Oak tray")],
            }),
        ],
        [
          "another Product claims the listing",
          ({ home }) => stocked(home, "Red cup", { seen: TRAY }),
        ],
      ];
      it.each(
        CHANGES.flatMap(([what, change]) =>
          ["Use Oak tray", "Leave it without a Product"].map(
            (label) => [label, what, change] as const,
          ),
        ),
      )(
        "asks again instead of saving \u201C%s\u201D when %s",
        async (label, _, change) => {
          const item = await unsure();
          const { home, tray, asked, link, run: active } = item;
          const pick = async (): Promise<[string, string[]]> => {
            const [question] = await questions(home);
            const id = question!
              .parts!.find(({ title }) => title.startsWith("Oak tray"))!
              .choices.find((one) => one.label.startsWith(label))!.id;
            return [question!.id, [id]];
          };
          const old = await pick();
          await change(item);
          await expect(answer(home, ...old)).rejects.toThrow(
            "changed since you opened this",
          );
          // Nor does it once another Run asked about what is there now.
          await link(asked, "again");
          await expect(answer(home, ...old)).rejects.toThrow(
            "Nothing was saved",
          );
          expect(await linkOf(tray)).toBeNull();
          expect(await readRunRepairWrites(ctx.db, active.id)).toEqual([]);
          await answer(home, ...(await pick()));
          expect(await linkOf(tray)).toBe(
            label === "Use Oak tray" ? item.namesake : null,
          );
        },
      );

      it("drops a part it can no longer look at", async () => {
        const { home, tray, run: active } = await unsure();
        const [question] = await questions(home);
        await reread(active, { text: "Sign in" });
        const pick = choiceOf(question, "Oak tray", "Use Oak tray");
        await expect(answer(home, question!.id, [pick])).rejects.toThrow(
          "Nothing was saved. \u201COak tray\u201D: The page is not one complete order",
        );
        expect(await linkOf(tray)).toBeNull();
        expect(await questions(home)).toMatchObject([
          { parts: [{ title: "Pine mug" }] },
        ]);
      });

      it("says with each other answer what speaks against it", async () => {
        const { home, code, link } = await itemized(
          ["Pine syrup"],
          mugRow("8 oz", LISTING, "Pine syrup"),
        );
        const big = await stocked(home, "Pine syrup 16 oz");
        await link([
          { expenseShortcode: code, choices: [newMug, { existing: big }] },
        ]);
        const [question] = await questions(home);
        expect(question!.parts).toMatchObject([
          {
            reason: "Several Products could be this item.",
            choices: [
              {
                label:
                  "Use Pine syrup 16 oz. Near this item, the page shows another size than Pine syrup 16 oz has.",
              },
              { label: "Add it as a new Product" },
              { label: "Leave it without a Product" },
            ],
          },
        ]);
      });

      it.each([
        [
          "the page moved",
          ({ run: active }: Pick<Item, "run">) =>
            reread(active, { finalUrl: `https://${HOST}/another/1001` }),
        ],
        [
          "the purchase has another total",
          () => q().update(purchase).set({ statedTotal: 2100n }),
        ],
        ["the saved page was removed", () => q().delete(browserOrderLocator)],
        [
          "the saved page lost its purchase",
          () => q().update(browserOrderLocator).set({ purchaseId: null }),
        ],
        [
          "the saved page lost its address",
          () =>
            q()
              .update(browserOrderLocator)
              .set({ detailUrl: null, verifiedAt: null }),
        ],
      ])("saves no order page on an old yes when %s", async (_, change) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const active = await repairRun(home, target, {
          page: orderPage("Pine mug"),
        });
        await q()
          .insert(browserOrderLocator)
          .values({
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
            purchaseId: target.id,
            orderKey: `order:${ORDER}`,
            orderId: ORDER,
            detailUrl: `https://${HOST}/old/1001`,
            verifiedAt: new Date("2026-01-02T03:04:05.678Z"),
          });
        await active.savePage();
        const yes = async (): Promise<[string, string[]]> => {
          const [question] = await questions(home);
          return [question!.id, [question!.parts![0]!.choices[0]!.id]];
        };
        const old = await yes();
        await change(active);
        const before = await q().select().from(browserOrderLocator);
        await expect(answer(home, ...old)).rejects.toThrow(
          "changed since you opened this",
        );
        expect(await q().select().from(browserOrderLocator)).toEqual(before);
        await answer(home, ...(await yes()));
        const [saved] = await q().select().from(browserOrderLocator);
        expect(saved).toMatchObject({ purchaseId: target.id });
        expect(saved!.detailUrl).not.toContain("/old/");
      });

      it.each(["Use Blue mug", "Add it as a new Product"])(
        "learns nothing from \u201C%s\u201D when two items share an address",
        async (label) => {
          const { home, codes, link } = await itemized(
            ["Pine mug", "Oak tray"],
            {
              page: orderPage("Pine mug\nOak tray", {
                links: [listed(), listed(LISTING, "Oak tray", "link_2")],
              }),
            },
          );
          const cup = await stocked(home, "Blue mug");
          await link([
            { expenseShortcode: codes[0]!, choices: [{ existing: cup }] },
          ]);
          const [question] = await questions(home);
          expect(question!.parts![0]!.reason).toContain(
            "The page links another item of this purchase to the same listing.",
          );
          await answer(home, question!.id, [
            choiceOf(question, "Pine mug", label),
          ]);
          expect(await linkOf(codes[0]!)).not.toBeNull();
          expect(await q().$count(browserProductEvidence)).toBe(0);
        },
      );

      it("teaches no listing to one of two items with one title", async () => {
        const { home, codes, link } = await itemized(["Pine mug", "Pine mug"]);
        const cup = await stocked(home, "Blue mug");
        await link(
          codes.map((expenseShortcode) => ({
            expenseShortcode,
            choices: [{ existing: cup }],
          })),
        );
        const [question] = await questions(home);
        const picks = question!.parts!.map(({ choices }) => choices[0]!.id);
        await answer(home, question!.id, picks);
        expect(await Promise.all(codes.map(linkOf))).toEqual([cup, cup]);
        expect(await q().$count(browserProductEvidence)).toBe(0);
      });

      it("states another Product's code when both Products are offered", async () => {
        const { home, code, link } = await itemized(
          undefined,
          mugRow("SKU MUG-RED"),
        );
        const holder = await stocked(home, "Blue mug", { seen: LISTING });
        const coded = await stocked(home, "Red cup", { sku: "MUG-RED" });
        const choices = [{ existing: holder }, { existing: coded }];
        await link([{ expenseShortcode: code, choices }]);
        const [question] = await questions(home);
        expect(question!.parts).toMatchObject([
          {
            reason: "The page prints another Product's code near this item.",
            choices: [
              { label: "Use Blue mug" },
              {
                label: "Use Red cup. Blue mug already has this item's listing.",
              },
              {},
              {},
            ],
          },
        ]);
      });

      it.each([
        ["Use Blue mug", "together"],
        ["Use Blue mug", "in turn"],
        ["Add it as a new Product", "in turn"],
      ])(
        "teaches no listing two Runs saw on two items (%s, %s)",
        async (label, order) => {
          const item = await itemized(["Pine mug", "Oak tray"], {
            page: orderPage("Pine mug", { links: [listed()] }),
          });
          const { home, target } = item;
          const [mug, tray] = item.codes;
          const cup = await stocked(home, "Blue mug");
          const board = await stocked(home, "Red cup");
          await item.link([
            { expenseShortcode: mug!, choices: [{ existing: cup }] },
          ]);
          await over(item);
          const later = await repairRun(home, target, {
            page: orderPage("Oak tray", {
              links: [listed(LISTING, "Oak tray")],
            }),
          });
          const asked = [
            { expenseShortcode: tray!, choices: [{ existing: board }] },
          ];
          await later.link(asked);
          const [question] = await questions(home);
          const picks = [
            choiceOf(question, "Pine mug", label),
            choiceOf(question, "Oak tray", "Use Red cup"),
          ];
          const turns =
            order === "together" ? [picks] : picks.map((id) => [id]);
          for (const [turn, ids] of turns.entries()) {
            // A Run that asks about the tray again changes nothing.
            await later.link(asked, `turn ${turn}`);
            await answer(home, question!.id, ids);
            expect(await q().$count(browserProductEvidence)).toBe(0);
          }
          expect(await linkOf(mug!)).not.toBeNull();
          expect(await linkOf(tray!)).toBe(board);
        },
      );

      it("drops what another read asked once the item is as it was left", async () => {
        const item = await unsure();
        const { home, asked, link, run: active } = item;
        const titles = async () =>
          (await questions(home)).flatMap(({ parts }) =>
            parts!.map(({ title }) => title),
          );
        const leave = "Leave it without a Product";
        const [question] = await questions(home);
        await answer(home, question!.id, [
          choiceOf(question, "Pine mug", leave),
        ]);
        const read = async (href: string, requestKey: string) => {
          await reread(active, { links: [listed(href), goods.links[1]!] });
          await link(asked, requestKey);
          return (await titles()).toSorted();
        };
        expect(await read(`${LISTING}-2`, "moved")).toEqual([
          "Oak tray",
          "Pine mug",
        ]);
        const [reopened] = await questions(home);
        const old = choiceOf(reopened, "Pine mug", "Add it as a new Product");
        expect(await read(LISTING, "back")).toEqual(["Oak tray"]);
        await expect(answer(home, reopened!.id, [old])).rejects.toThrow(
          "Nothing was saved",
        );

        // The last part takes the question with it.
        await answer(home, reopened!.id, [
          choiceOf(reopened, "Oak tray", leave),
        ]);
        expect(await read(`${LISTING}-3`, "moved again")).toEqual(["Pine mug"]);
        expect(await read(LISTING, "back again")).toEqual([]);
      });

      it("keeps a listing edited while its undo waited", async () => {
        const item = await itemized(["Oak tray"]);
        const { home, target, code, link, run: active } = item;
        const namesake = await stocked(home, "Oak tray");
        await link([{ expenseShortcode: code, choices: [newMug] }]);
        const [question] = await questions(home);
        await answer(home, question!.id, [
          choiceOf(question, "Oak tray", "Use Oak tray"),
        ]);
        const [write] = await readRunRepairWrites(ctx.db, active.id);
        let undone: Promise<string> = Promise.resolve("");
        await withTransactionDatabase(ctx.db, async (tx) => {
          await repositoryQueries(tx)
            .update(browserProductEvidence)
            .set({ sku: "TRAY-2" });
          undone = undoWrite(home, target.id, write!.receiptRef).then(
            () => "undone",
            String,
          );
          await vi.waitFor(async () => {
            const { rows } = await repositoryQueries(tx).execute<{
              n: number;
            }>(
              sql`select count(*)::int as n from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
            );
            expect(rows[0]!.n).toBeGreaterThan(0);
          });
        });
        expect(await undone).toContain("changed since. Undo is refused.");
        expect(await linkOf(code)).toBe(namesake);
        expect(await q().select().from(browserProductEvidence)).toMatchObject([
          { sku: "TRAY-2" },
        ]);
      });

      it.each([
        [
          "edited",
          () => q().update(browserProductEvidence).set({ sku: "TRAY-2" }),
        ],
        [
          "replaced",
          async () => {
            const [row] = await q().delete(browserProductEvidence).returning();
            await q()
              .insert(browserProductEvidence)
              .values({ ...row!, id: crypto.randomUUID(), sku: "TRAY-2" });
          },
        ],
      ])("keeps an answer whose listing was %s", async (_, change) => {
        const {
          home,
          target,
          code,
          link,
          run: active,
        } = await itemized(["Oak tray"]);
        const namesake = await stocked(home, "Oak tray");
        await link([{ expenseShortcode: code, choices: [newMug] }]);
        const [question] = await questions(home);
        await answer(home, question!.id, [
          choiceOf(question, "Oak tray", "Use Oak tray"),
        ]);
        await change();
        const [write] = await readRunRepairWrites(ctx.db, active.id);
        await expect(
          undoWrite(home, target.id, write!.receiptRef),
        ).rejects.toThrow("changed since. Undo is refused.");
        expect(await linkOf(code)).toBe(namesake);
        expect(await q().select().from(browserProductEvidence)).toMatchObject([
          { url: TRAY, sku: "TRAY-2" },
        ]);
      });

      it.each([
        // Another store's, and this store's own beside a year in the address.
        ["1237", "synthetic-bolts", LISTING],
        ["2024", null, `https://${HOST}/2024/pine-mug`],
        ["1237", "synthetic-bolts", `https://${HOST}/1237/pine-mug`],
      ])(
        "takes no short number %s of %s for the item's code",
        async (sku, source, href) => {
          const { home, code, link } = await itemized(undefined, {
            page: orderPage("Ship to\n10 Example St 00000-1237\nPine mug", {
              links: [listed(href)],
            }),
          });
          await stocked(home, "Oak bolt", { sku });
          const named = await stocked(home, "Pine mug");
          if (source) {
            await q()
              .insert(externalSource)
              .values({ slug: source, label: "Bolts" });
            await q().update(entityExternalId).set({ source });
          }
          await link([
            { expenseShortcode: code, choices: [{ existing: named }] },
          ]);
          const [question] = await questions(home);
          const [part] = question!.parts!;
          expect(part!.reason).not.toContain("looks like the same item");
          expect(part!.choices[0]!.product!.id).toBe(named);
        },
      );

      it.each([
        [
          "the purchase changes hands",
          async ({ target }: Item) => {
            const other = await insert(ctx.db, "ledgerParty", {
              kind: "member",
              name: "Synthetic housemate",
            });
            await q()
              .update(purchase)
              .set({ purchaserOverrideId: other.id })
              .where(eq(purchase.id, target.id));
          },
        ],
        [
          "the items are settled elsewhere",
          async ({ home, codes }: Item) => {
            const productId = await stocked(home, "Red cup");
            for (const code of codes)
              await updateExpense(ctx.db, code, { productId }, ctx.actor);
          },
        ],
      ])("closes by itself when %s", async (_, change) => {
        const item = await unsure();
        const [question] = await questions(item.home);
        const picked = choiceOf(question, "Oak tray", "Use Oak tray");
        await change(item);
        expect(await questions(item.home)).toEqual([]);
        await expect(answer(item.home, question!.id, [picked])).rejects.toThrow(
          "already been answered",
        );
      });

      it("adds a new Product, and obeys the household's stop", async () => {
        const { home, target, mug, tray, run: active } = await unsure();
        const [question] = await questions(home);
        const create = choiceOf(
          question,
          "Pine mug",
          "Add it as a new Product",
        );
        await setRepairWritesSwitch(ctx.db, { enabled: false });
        await expect(answer(home, question!.id, [create])).rejects.toThrow(
          "stopped",
        );
        const leave = "Leave it without a Product";
        await answer(home, question!.id, [
          choiceOf(question, "Oak tray", leave),
        ]);
        expect(await linkOf(tray)).toBeNull();
        await setRepairWritesSwitch(ctx.db, { enabled: true });
        await answer(home, question!.id, [create]);
        const made = await linkOf(mug);
        expect(made).not.toBeNull();
        // Blue mug keeps the listing to itself.
        expect(await q().$count(browserProductEvidence)).toBe(2);
        const [write] = await readRunRepairWrites(ctx.db, active.id);
        await undoWrite(home, target.id, write!.receiptRef);
        const gone = and(eq(product.shortcode, made!), notDeleted(product));
        expect(await q().$count(product, gone)).toBe(0);
      });

      it.each([
        ["with", { orderId: ORDER }],
        ["without", {}],
      ])(
        "replaces a saved page on a yes, and undo restores it, %s a number",
        async (_name, options) => {
          const home = await household();
          const target = await bankPurchase(home, options);
          const active = await repairRun(home, target, {
            page: orderPage("Pine mug"),
          });
          const row = () =>
            q()
              .select({
                purchaseId: browserOrderLocator.purchaseId,
                orderId: browserOrderLocator.orderId,
                detailUrl: browserOrderLocator.detailUrl,
                verifiedAt: browserOrderLocator.verifiedAt,
              })
              .from(browserOrderLocator);
          await q()
            .insert(browserOrderLocator)
            .values({
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              purchaseId: target.id,
              orderKey: `order:${ORDER}`,
              orderId: null,
              detailUrl: `https://${HOST}/old/1001`,
              verifiedAt: new Date("2026-01-02T03:04:05.678Z"),
            });
          const before = [await row(), await stateOf(target.id)];
          await active.savePage();
          const [question] = await questions(home);
          const [part] = question!.parts!;
          expect(part!.reason).toContain("Another page is already saved");
          expect(part!.choices[0]!.label).toContain("replace the saved page");
          expect([await row(), await stateOf(target.id)]).toEqual(before);

          // Yes was about that page. Another one saved since closes it.
          const setPage = (detailUrl: string) =>
            q().update(browserOrderLocator).set({ detailUrl });
          await setPage(`https://${HOST}/newer/1001`);
          expect(await questions(home)).toEqual([]);
          await expect(
            answer(home, question!.id, [part!.choices[0]!.id]),
          ).rejects.toThrow("already been answered");
          await setPage(`https://${HOST}/old/1001`);

          await answer(home, question!.id, [part!.choices[0]!.id]);
          expect(await row()).toMatchObject([
            { detailUrl: `https://${HOST}/orders/1001`, orderId: ORDER },
          ]);
          const [write] = await readRunRepairWrites(ctx.db, active.run.id);
          await undoWrite(home, target.id, write!.receiptRef);
          expect([await row(), await stateOf(target.id)]).toEqual(before);
        },
      );

      it("keeps each order one dispatch asked about", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target, {
          page: orderPage("Pine mug"),
        });
        await active.savePage();
        const next = "TEST-3003";
        await reread(active.run, orderPage("Pine mug", {}, next));
        await active.savePage({ requestKey: "next", orderId: next });
        const asks = await readRunAsks(ctx.db, active.run.id);
        expect(asks.map(({ title }) => title).sort()).toEqual([
          `Order ${ORDER}`,
          `Order ${next}`,
        ]);
      });

      it("asks nothing about a page that is saved already", async () => {
        const { home, target, run: first, savePage } = await itemized();
        expect(await savePage()).toMatchObject({ status: "applied" });
        const other = await repairRun(home, target, { query: "?page=2" });
        await other.savePage();
        const [question] = await questions(home);
        const [replace] = question!.parts![0]!.choices;
        await answer(home, question!.id, [replace!.id]);
        const [write] = await readRunRepairWrites(ctx.db, other.run.id);
        await undoWrite(home, target.id, write!.receiptRef);
        expect(await savePage({ requestKey: "again" })).toMatchObject({
          reason: "already_saved",
        });
        expect(await questions(home)).toEqual([]);
        expect(await readRunAsks(ctx.db, first.id)).toEqual([]);
      });

      it("asks nothing when another page is saved meanwhile", async () => {
        const { home, target, savePage } = await itemized();
        const saving = await withTransactionDatabase(ctx.db, async (tx) => {
          await repositoryQueries(tx)
            .insert(browserOrderLocator)
            .values({
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              purchaseId: target.id,
              orderKey: `order:${ORDER}`,
              orderId: ORDER,
              detailUrl: `https://${HOST}/meanwhile/1001`,
              verifiedAt: new Date(),
            });
          const result = savePage();
          await untilBlocked(tx);
          return { result };
        });
        expect(await saving.result).toMatchObject({ reason: "conflict" });
        expect(await questions(home)).toEqual([]);
      });

      it("offers the Product with the item's code first, and links it next time", async () => {
        const home = await household();
        const named = await stocked(home, "Pine mug");
        const coded = await stocked(home, "Pine mug, boxed", { sku: "ZQ-77" });
        const buy = (orderId: string, more = "") =>
          itemized(undefined, {
            home,
            orderId,
            page: orderPage(
              `Pine mug${more}`,
              { links: [listed(`${LISTING}/ZQ-77`)] },
              orderId,
            ),
          });
        // The store's suggestions follow the last item.
        const first = await buy(
          "TEST-1002",
          "\nYou may like\nJar 16 oz\nJar 8 oz",
        );
        const asked = [
          { expenseShortcode: first.code, choices: [{ existing: named }] },
        ];
        expect(reasons(await first.link(asked))).toEqual(["needs_choice"]);
        const [question] = await questions(home);
        const [part] = question!.parts!;
        expect(part!.reason).toBe(
          "Pine mug, boxed looks like the same item, but its store page isn't saved yet.",
        );
        expect(part!.choices.map(({ product: one }) => one?.id)).toEqual([
          coded,
          named,
          undefined,
          undefined,
        ]);
        await over(first);
        await answer(home, question!.id, [part!.choices[0]!.id]);

        const second = await buy("TEST-1003");
        expect(
          reasons(
            await second.link([
              { expenseShortcode: second.code, choices: [{ existing: coded }] },
            ]),
          ),
        ).toEqual(["applied"]);
      });

      it("shows no question about an item that a later Run linked", async () => {
        const { home, target, code, link, ...first } = await itemized();
        const existing = await stocked(home, "Pine mug");
        const asked = [{ expenseShortcode: code, choices: [{ existing }] }];
        expect(reasons(await link(asked))).toEqual(["needs_choice"]);
        const shown = async () => [
          (await questions(home)).length,
          (await countOpenNeedsYouQuestions(ctx.db, home.party.id)).totalCount,
        ];
        expect(await shown()).toEqual([1, 1]);
        await over(first);
        await keepAddress(home, existing, LISTING, { seen: home.vendor.id });
        const later = await repairRun(home, target, {
          page: orderPage("", goodsOf(["Pine mug"])),
        });
        expect(reasons(await later.link(asked))).toEqual(["applied"]);
        expect(await shown()).toEqual([0, 0]);
      });

      it("counts the page a Run starts from as missing until it is saved", async () => {
        const home = await household();
        await q()
          .update(vendorTable)
          .set({ orderEvidence: "online_account" })
          .where(eq(vendorTable.id, home.vendor.id));
        const { run: active, savePage } = await itemized(undefined, { home });
        const isMissing = async () =>
          (
            await loadPurchaseRepairContext(ctx.db, active.id)
          ).purchase?.gaps?.includes("missing_order_url");
        expect(await isMissing()).toBe(true);
        expect(await savePage()).toMatchObject({ status: "applied" });
        expect(await isMissing()).toBe(false);
      });

      it("asks whether a page is this purchase's order", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target, {
          page: orderPage("Pine mug"),
        });
        const save = (requestKey: string) => active.savePage({ requestKey });
        expect(await save("page")).toMatchObject({
          reason: "needs_choice",
          detail: expect.stringContaining("Cubby has asked the member."),
        });
        const [question] = await questions(home);
        expect(question).toMatchObject({
          prompt: "Is this the order for this purchase?",
          parts: [
            {
              title: `Order ${ORDER}`,
              reason: "Nothing saved ties this order to this purchase.",
              choices: [
                { label: "Yes, save this order's number and page" },
                { label: "No, leave the purchase as it is" },
              ],
            },
          ],
        });
        const [yes] = question!.parts![0]!.choices;
        const before = await stateOf(target.id);
        await over(active);
        await answer(home, question!.id, [yes!.id]);
        const orderId = async () => {
          const [row] = await q()
            .select({ orderId: purchase.orderId })
            .from(purchase)
            .where(eq(purchase.id, target.id));
          return row!.orderId;
        };
        expect(await orderId()).toBe(ORDER);
        expect(await questions(home)).toEqual([]);
        const [write] = await readRunRepairWrites(ctx.db, active.run.id);
        await undoWrite(home, target.id, write!.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);

        // Undone, it is asked again. Declined, it is not.
        await q()
          .update(run)
          .set({ status: "running" })
          .where(eq(run.id, active.run.id));
        await save("after undo");
        const [again] = await questions(home);
        expect(again!.parts![0]!.reason).toContain("undone or declined");
        const no = again!.parts![0]!.choices[1]!.id;
        await answer(home, again!.id, [no]);
        expect(await readRunAsks(ctx.db, active.run.id)).toHaveLength(1);
        expect(await save("after no")).toMatchObject({ reason: "held" });
        expect(await questions(home)).toEqual([]);
      });

      it("does not itemize an order the member said is not this purchase", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target);
        await active.savePage({ requestKey: "page" });
        const [question] = await questions(home);
        await answer(home, question!.id, [question!.parts![0]!.choices[1]!.id]);
        expect(await refusal(() => active.itemize())).toBe("needs_member");
        // Setting the number is the member's later word.
        await updatePurchase(
          ctx.db,
          parseShortcodeFor("purchase", target.shortcode),
          { orderId: ORDER },
          ctx.actor,
        );
        applied(await active.itemize({ requestKey: "again" }));
      });
    });

    describe("saving a Product's cover", () => {
      const PNG = [
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNYAAAAogCh3I2xzAAAAABJRU5ErkJggg==",
      ].map((photo) => Buffer.from(photo, "base64"));
      const storage = productionImageStoragePorts.objectStorage;
      /** Object keys that were stored and not deleted since. */
      let stored: Map<string, Buffer>;
      let verifier: MockInstance<typeof runFeature.runStructuredFeature>;
      beforeEach(() => {
        stored = new Map();
        const get = async (key: string) =>
          new Response(new Uint8Array(stored.get(key)!));
        vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
        vi.spyOn(storage, "getObject").mockImplementation(get);
        vi.spyOn(storage, "upload").mockImplementation(async (file) => {
          stored.set(file.key, Buffer.from(file.body as Uint8Array));
        });
        vi.spyOn(storage, "deleteObject").mockImplementation(async (key) => {
          stored.delete(key);
        });
        verifier = vi
          .spyOn(runFeature, "runStructuredFeature")
          .mockResolvedValue({ verdict: "product_photo" });
      });
      afterEach(() => void vi.restoreAllMocks());

      type Page = Partial<BrowserCommandObservation>;
      /** A bought item with a Product, and its listing's page with a photo. */
      async function photographed(
        options: {
          name?: string;
          product?: string;
          seen?: string | null;
          order?: Page;
          page?: Page;
          names?: string[];
        } = {},
      ) {
        const { name = "Pine mug", seen = LISTING } = options;
        const item = await itemized([name, ...(options.names ?? [])], {
          page: orderPage(name, {
            links: [listed(LISTING, name)],
            ...options.order,
          }),
        });
        const { home, run: active, target } = item;
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        await q()
          .update(run)
          .set({
            input: sql`${run.input} || '{"includedOnly": true}'::jsonb`,
          })
          .where(eq(run.id, active.id));
        const productShortcode = await stocked(
          home,
          options.product ?? name,
          seen ? { seen } : {},
        );
        await updateExpense(
          ctx.db,
          item.code,
          { productId: productShortcode },
          ctx.actor,
        );
        const [read] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.runId, active.id));
        const stage = async (at = 0) => {
          const key = crypto.randomUUID();
          const image = await createPendingImageRecord(ctx.db, {
            key,
            filename: "photo.png",
            size: PNG[at]!.length,
            contentType: "image/png",
          });
          stored.set(key, PNG[at]!);
          await q().insert(browserMediaReservation).values({
            imageId: image.id,
            grantId: read!.targetGrantId!,
            userId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
            contentType: "image/png",
            byteLength: PNG[at]!.length,
          });
          return { ...image, key };
        };
        /** Follow the order page's link to a page that shows one photo. */
        const show = async (photo: { shortcode: string }, page: Page = {}) => {
          const id = crypto.randomUUID();
          await q()
            .insert(browserAgentCommand)
            .values({
              ...read!,
              id,
              piTaskId: id,
              kind: "follow",
              url: LISTING,
              observation: {
                ...read!.observation!,
                url: LISTING,
                finalUrl: LISTING,
                kind: "product",
                title: name,
                headings: [name],
                text: name,
                links: [],
                tables: [],
                images: [
                  {
                    ref: "i1",
                    alt: name,
                    src: `${LISTING}.png`,
                    width: 24,
                    height: 24,
                    stagedMediaKey: parseShortcodeFor("image", photo.shortcode),
                  },
                ],
                ...page,
              },
            });
          return browserPageReference(id);
        };
        const photo = await stage();
        const request: SaveProductCoverRequest = {
          requestKey: "cover",
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          productShortcode,
          pageRef: await show(photo, options.page),
          coverKey: parseShortcodeFor("image", photo.shortcode),
        };
        const save = (change: Partial<SaveProductCoverRequest> = {}) =>
          saveProductCover(
            ctx.db,
            { ...ctx.actor, writeSource: "pi_repair" },
            (db, work) =>
              withTransactionDatabase(db, (tx) =>
                work(tx, {
                  runId: active.id,
                  generation: active.dispatchEventId,
                }),
              ),
            { ...request, ...change },
          );
        return {
          ...item,
          productShortcode,
          orderPageRef: await browserPageReference(read!.id),
          photo,
          stage,
          show,
          save,
        };
      }
      type Photographed = Awaited<ReturnType<typeof photographed>>;
      const covers = async (code: string) =>
        q()
          .select({ image: image.shortcode })
          .from(entityAttachment)
          .innerJoin(image, eq(image.id, entityAttachment.imageId))
          .innerJoin(product, eq(product.id, entityAttachment.entityId))
          .where(
            and(eq(product.shortcode, code), notDeleted(entityAttachment)),
          );
      const saved = (result: SaveProductCoverResult) => {
        if (result.status !== "applied")
          throw new Error(JSON.stringify(result));
        return result;
      };
      /** Refused, with nothing written and the photo kept for another try. */
      const refusedAs = async (
        { productShortcode, photo, target }: Photographed,
        attempt: () => Promise<SaveProductCoverResult>,
        reason: string,
        coversBefore = 0,
      ) => {
        const before = await stateOf(target.id);
        const files = [...stored.keys()];
        expect(await attempt()).toMatchObject({ status: "refused", reason });
        expect(await covers(productShortcode)).toHaveLength(coversBefore);
        expect(await stateOf(target.id)).toEqual(before);
        expect([...stored.keys()]).toEqual(files);
        expect(stored.has(photo.key)).toBe(true);
      };

      it("saves the first cover once, moves no money, and undo removes it", async () => {
        const item = await photographed();
        const { home, target, productShortcode, photo, save } = item;
        const before = await stateOf(target.id);
        const receipt = saved(await save());
        expect(receipt).toMatchObject({ productShortcode, replayed: false });
        const own = [{ image: receipt.imageShortcode }];
        expect(await covers(productShortcode)).toEqual(own);
        expect(await stateOf(target.id)).toEqual(before);
        // The staged file is gone, and the Product's own copy stays.
        expect(stored.has(photo.key)).toBe(false);
        expect(stored.size).toBe(1);
        expect(verifier).toHaveBeenCalledOnce();

        expect(await save()).toEqual({ ...receipt, replayed: true });
        await expect(save({ orderPageRef: item.orderPageRef })).rejects.toThrow(
          "already used",
        );
        expect(await covers(productShortcode)).toEqual(own);
        expect(await readRunRepairWrites(ctx.db, item.run.id)).toMatchObject([
          { kind: "save_product_cover", productShortcode, undone: false },
        ]);

        await undoWrite(home, target.id, receipt.receiptRef);
        expect(await covers(productShortcode)).toEqual([]);
        expect(await stateOf(target.id)).toEqual(before);
        expect(await save()).toMatchObject({ replayed: true, undone: true });
        // What a member took off stays off.
        const next = await item.stage(1);
        const again = {
          requestKey: "again",
          pageRef: await item.show(next),
          coverKey: parseShortcodeFor("image", next.shortcode),
        };
        expect(await save(again)).toMatchObject({ reason: "held" });
        expect(await covers(productShortcode)).toEqual([]);
      });

      it("needs the order page for a Product without a listing", async () => {
        const item = await photographed({ seen: null });
        const { save, orderPageRef, productShortcode } = item;
        await refusedAs(item, save, "wrong_listing");
        saved(await save({ orderPageRef }));
        expect(await covers(productShortcode)).toHaveLength(1);
      });

      it.each<[string, Parameters<typeof photographed>[0]]>([
        [
          "another size's listing is saved on the Product",
          {
            name: "Pine flour 15 lb",
            page: { title: "Pine flour 4.5 lb" },
          },
        ],
        [
          "the Product is another size than the item",
          { name: "Pine flour 15 lb", product: "Pine flour 4.5 lb" },
        ],
        [
          "the listing is another version",
          {
            name: "Fruit yogurt Strawberry",
            page: { title: "Fruit yogurt Blueberry" },
          },
        ],
        [
          "the page is not the saved listing",
          { page: { finalUrl: `${LISTING}-2` } },
        ],
        [
          "the Product has another listing at this store",
          { seen: `${LISTING}-old` },
        ],
        [
          "the order page links the item to two places",
          {
            seen: null,
            order: {
              links: [listed(), listed(`${LISTING}-2`, "Pine mug", "link_2")],
            },
          },
        ],
        [
          "the order page links another item there too",
          {
            seen: null,
            names: ["Oak tray"],
            order: { links: [listed(), listed(LISTING, "Oak tray", "link_2")] },
          },
        ],
        ["two items share the title", { seen: null, names: ["Pine mug"] }],
      ])("refuses when %s", async (_, options) => {
        const item = await photographed(options);
        await refusedAs(
          item,
          () => item.save({ orderPageRef: item.orderPageRef }),
          "wrong_listing",
        );
        expect(verifier).not.toHaveBeenCalled();
      });

      it("refuses a listing two Products have", async () => {
        const item = await photographed();
        await stocked(item.home, "Red cup", { seen: LISTING });
        await refusedAs(item, item.save, "wrong_listing");
        expect(verifier).not.toHaveBeenCalled();
      });

      const OLD = `https://${HOST}/items/old-mug`;
      it.each<[string, string, (item: Photographed) => Promise<unknown>]>([
        ...(["seen", "sold"] as const).map(
          (how): [string, string, (item: Photographed) => Promise<unknown>] => [
            `another Product has the page as ${how} at another store`,
            "Another Product has this page",
            async ({ home }) => {
              const { id } = await storeBeside(home, how === "seen");
              const cup = await stocked(home, "Red cup");
              await keepAddress(home, cup, LISTING, { [how]: id });
            },
          ],
        ),
        [
          "its listing is on another host of the store",
          "another listing at this store",
          ({ home, productShortcode }) =>
            keepAddress(
              home,
              productShortcode,
              OLD.replace("https://", "https://www."),
            ),
        ],
        [
          "its listing is at a store that shares the orders",
          "another listing at this store",
          async ({ home, productShortcode }) => {
            const { id } = await storeBeside(home, true);
            const old = "https://wholefoodsmarket.com/items/old-mug";
            await keepAddress(home, productShortcode, old, { seen: id });
          },
        ],
        [
          "its listing on that store's host names no store",
          "another listing at this store",
          async ({ home, productShortcode }) => {
            await storeBeside(home, true);
            const old = "https://www.wholefoodsmarket.com/items/old-mug";
            await keepAddress(home, productShortcode, old);
          },
        ],
      ])("refuses when %s", async (_, detail, change) => {
        const item = await photographed({ seen: null });
        const { orderPageRef, productShortcode } = item;
        await change(item);
        expect(await item.save({ orderPageRef })).toMatchObject({
          status: "refused",
          reason: "wrong_listing",
          detail: expect.stringContaining(detail),
        });
        expect(await covers(productShortcode)).toEqual([]);
        expect(verifier).not.toHaveBeenCalled();
      });

      it("allows a Product that an unrelated store lists too", async () => {
        const item = await photographed({ seen: null });
        const { home, orderPageRef, productShortcode } = item;
        const { id } = await storeBeside(home);
        const elsewhere = "https://outlet.example/items/pine-mug";
        await keepAddress(home, productShortcode, elsewhere, { sold: id });
        saved(await item.save({ orderPageRef }));
        expect(await covers(productShortcode)).toHaveLength(1);
      });

      it("refuses a Product that is on no item, or has a cover", async () => {
        const item = await photographed();
        const other = await stocked(item.home, "Red cup");
        await refusedAs(
          item,
          () => item.save({ productShortcode: other }),
          "not_on_purchase",
        );
        saved(await item.save());
        const next = await item.stage(1);
        const again = {
          requestKey: "again",
          pageRef: await item.show(next),
          coverKey: parseShortcodeFor("image", next.shortcode),
        };
        await refusedAs(
          { ...item, photo: next },
          () => item.save(again),
          "has_cover",
          1,
        );
        expect(verifier).toHaveBeenCalledOnce();
      });

      it.each<[string, string, (item: Photographed) => Promise<unknown>]>([
        [
          "the photo is not the Product's",
          "Failed visual product verification",
          async () => verifier.mockResolvedValue({ verdict: "wrong_product" }),
        ],
        [
          "the photo was used already",
          "no live member reservation",
          () =>
            q().update(browserMediaReservation).set({ consumedAt: new Date() }),
        ],
        [
          "the photo is used while the model looks",
          "",
          async () =>
            verifier.mockImplementation(async () => {
              await q()
                .update(browserMediaReservation)
                .set({ consumedAt: new Date() });
              return { verdict: "product_photo" };
            }),
        ],
        [
          "the photo is swapped after the model looked",
          "The photo is gone.",
          async ({ photo }) =>
            verifier.mockImplementation(async () => {
              stored.set(photo.key, PNG[1]!);
              return { verdict: "product_photo" };
            }),
        ],
      ])("refuses when %s", async (_, detail, change) => {
        const item = await photographed();
        await change(item);
        const files = [...stored.keys()];
        await expect(item.save()).resolves.toMatchObject({
          status: "refused",
          reason: "photo_unusable",
          detail: expect.stringContaining(detail),
        });
        expect(await covers(item.productShortcode)).toEqual([]);
        expect([...stored.keys()]).toEqual(files);
      });

      it.each<
        [string, (item: Photographed) => Promise<unknown>, string | RegExp]
      >([
        [
          "the browser is revoked",
          () =>
            q().update(browserCompanionGrant).set({ revokedAt: new Date() }),
          /browser|scope|revoked|no completed page/iu,
        ],
        [
          "the Product gets a cover",
          async ({ productShortcode }) => {
            const [row] = await q()
              .select({ id: product.id })
              .from(product)
              .where(eq(product.shortcode, productShortcode));
            await createOrReuseAttachedImage(
              ctx.db,
              {
                key: "synthetic/own.png",
                filename: "own.png",
                contentType: "image/png",
                size: 10,
              },
              { entity: "product", id: row!.id },
            );
          },
          "has_cover",
        ],
        [
          "the Product is renamed",
          ({ productShortcode }) =>
            q()
              .update(product)
              .set({ name: "Pine mug, blue glaze" })
              .where(eq(product.shortcode, productShortcode)),
          "failed",
        ],
        [
          "another Product claims the listing",
          ({ home }) => stocked(home, "Red cup", { seen: LISTING }),
          "wrong_listing",
        ],
        [
          "the household stops changes",
          () => setRepairWritesSwitch(ctx.db, { enabled: false }),
          "stopped",
        ],
      ])(
        "writes nothing when, before the write, %s",
        async (_, change, expected) => {
          const item = await photographed();
          // Everything but the write itself already happened.
          const upload = vi.mocked(storage.upload).getMockImplementation()!;
          vi.mocked(storage.upload).mockImplementationOnce(async (file) => {
            await upload(file);
            await change(item);
          });
          const outcome = await item
            .save()
            .then(
              (result) =>
                result.status === "refused" ? result.reason : "applied",
              String,
            );
          expect(outcome).toMatch(expected);
          expect(await readRunRepairWrites(ctx.db, item.run.id)).toEqual([]);
          // Only the staged file is left.
          expect([...stored.keys()]).toEqual([item.photo.key]);
        },
      );

      it("refuses undo once the cover was changed", async () => {
        const item = await photographed();
        const { home, target, productShortcode } = item;
        const receipt = saved(await item.save());
        await q().update(entityAttachment).set({ sortOrder: 10 });
        await expect(
          undoWrite(home, target.id, receipt.receiptRef),
        ).rejects.toThrow("cover changed");
        expect(await covers(productShortcode)).toHaveLength(1);
      });
    });
  });
});
