import { type BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { resolveProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import { reconcileSettledRun } from "~/domains/purchase-import/server/operations/run-review";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  deviceAlertDelivery,
  entityExternalId,
  expense,
  externalSource,
  product,
  purchase,
  run,
  vendorAccount,
  vendor as vendorTable,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { admitDailyQuestions } from "~/server/generic/push/repo/admission";
import { dispatchBackgroundAlerts } from "~/server/generic/push/repo/delivery";
import {
  givePhone,
  syntheticApnsCredentials,
} from "~/server/generic/push/repo/delivery.fixtures";
import type { Principal } from "~/server/http/authenticate";
import {
  createCubbyEventsExtension,
  encodeEventCursor,
} from "~/server/mcp/events";
import { withMcpPrincipal } from "~/server/mcp/principal-context";
import { createMcpClientValidator } from "~/server/mcp/validation";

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
  partyOf,
  itemizePurchaseFixture,
  ORDER,
  productLinkFixture,
  transactionPage,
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
      keepAddress,
      storeBeside,
      reasons,
      newMug,
      mugRow,
      readAgain,
    } = productLinkFixture(ctx);

    describe("asking the member", () => {
      const TRAY = GOODS[1][2];
      const OUTLET = "https://outlet.example/oak-tray";
      const questions = async (
        { party }: Pick<Household, "party">,
        target?: { id: string },
      ) =>
        (
          await readNeedsYouQuestions(ctx.db, {
            memberPartyId: party.id,
            ...(target ? { clusterKey: `repair:${target.id}` } : {}),
          })
        ).items as Extract<NeedsYouQuestionWire, { kind: "triage_decision" }>[];
      const byTitle = (
        list: Awaited<ReturnType<typeof questions>>,
        title: string,
      ) =>
        list.find((one) => one.prompt.includes(`\u201C${title}\u201D`)) ??
        list.find((one) => one.prompt.includes(title));
      const choiceOf = (
        question: Awaited<ReturnType<typeof questions>>[number] | undefined,
        label: string,
      ) => question!.actions.find((choice) => choice.label === label)!.id;
      const answer = (
        { party }: Pick<Household, "party">,
        questionId: string,
        actionId: string,
      ) =>
        answerNeedsYouQuestion(
          ctx.db,
          ctx.actor,
          { questionId, actionId },
          {
            memberPartyId: party.id,
            answer: (tx, row) =>
              answerRepairQuestion(
                tx,
                ctx.actor,
                partyOf({ party }),
                row,
                actionId,
              ),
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
      async function unsure(accountRun = false) {
        const item = await itemized(["Pine mug", "Oak tray"], {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        if (accountRun) {
          const { home, target } = item;
          await q()
            .insert(browserOrderLocator)
            .values({
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              purchaseId: target.id,
              orderKey: `order:${ORDER}`,
              orderId: ORDER,
              detailUrl: `https://${HOST}/orders/1001`,
              verifiedAt: new Date(),
            });
          const [old] = await q()
            .select()
            .from(vendorAccount)
            .where(eq(vendorAccount.vendorId, home.vendor.id));
          await q()
            .update(run)
            .set({
              input: {
                kind: "purchase_repair",
                targetKind: "vendor_account",
                mode: "repair",
                vendorAccountId: old!.id,
                vendorAccountShortcode: parseShortcodeFor(
                  "vendorAccount",
                  old!.shortcode,
                ),
                vendorId: home.vendor.id,
                vendorName: home.vendor.name,
                initialUrl: null,
                allowedOrigins: [HOST],
              },
            })
            .where(eq(run.id, item.run.id));
          await q()
            .update(purchase)
            .set({ vendorAccountId: old!.id })
            .where(eq(purchase.id, target.id));
        }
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
          "needs_member",
          "needs_member",
        ]);
        return { ...item, asked, listedMug, namesake, mug: mug!, tray: tray! };
      }

      it.each<[string, string, string[]]>([
        [
          "a new Product",
          "Add it as a new Product",
          ["Pine mug", "Pine mug tall blue"],
        ],
        ["one it has", "Use Pine mug tall blue", ["Pine mug tall blue"]],
      ])(
        "asks when only a Product with another name is offered, then saves %s",
        async (_, label, names) => {
          const item = await itemized(["Pine mug"], {
            page: transactionPage(),
          });
          const existing = await stocked(item.home, "Pine mug tall blue");
          expect(
            await item.link([
              { expenseShortcode: item.code, choices: [{ existing }] },
            ]),
          ).toMatchObject({
            lines: [
              {
                reason: "needs_member",
                detail: expect.stringContaining(
                  "does not settle that it is Pine mug tall blue",
                ),
              },
            ],
          });
          expect(await linkOf(item.code)).toBeNull();

          await over(item);
          const [question] = await questions(item.home);
          await answer(item.home, question!.id, choiceOf(question, label));
          expect(await linkOf(item.code)).not.toBeNull();
          expect(
            (await q().select({ name: product.name }).from(product))
              .map(({ name }) => name)
              .toSorted(),
          ).toEqual(names);
          expect(await q().$count(browserProductEvidence)).toBe(0);
        },
      );

      it.each([
        ["Pine mug", "Use Pine mug", 1],
        ["a new Product", "Add it as a new Product", 2],
      ])(
        "takes %s for one of two items with one title, at the first answer",
        async (_, label, count) => {
          const item = await itemized(["Pine mug", "Pine, Mug"], {
            page: transactionPage(),
          });
          await stocked(item.home, "Pine mug");
          const asked = [{ expenseShortcode: item.code, choices: [newMug] }];
          expect(reasons(await item.link(asked))).toEqual(["needs_member"]);
          await over(item);
          const [question] = await questions(item.home);
          await answer(
            item.home,
            question!.id,
            question!.actions.find((one) => one.label.startsWith(label))!.id,
          );
          expect(await linkOf(item.code)).not.toBeNull();
          expect(await q().$count(product)).toBe(count);
        },
      );

      it("makes the new Product a member asks for, also beside its namesake", async () => {
        const item = await itemized(["Pine mug"], { page: transactionPage() });
        const existing = await stocked(item.home, "Pine mug tall blue");
        const namesake = await stocked(item.home, "Pine mug");
        const asked = [
          { expenseShortcode: item.code, choices: [{ existing }] },
        ];
        expect(reasons(await item.link(asked))).toEqual(["needs_member"]);
        await over(item);
        const [question] = await questions(item.home);
        await answer(
          item.home,
          question!.id,
          question!.actions.find(({ label }) =>
            label.startsWith("Add it as a new Product"),
          )!.id,
        );
        const linked = await linkOf(item.code);
        expect(linked).not.toBeNull();
        expect([existing, namesake]).not.toContain(linked);
      });

      it.each<[string, string[], "create" | "existing", string]>([
        ["a new Product", [], "create", "Pine mug"],
        [
          "the Product that already has its name",
          ["Pine Mug"],
          "create",
          "Pine Mug",
        ],
        [
          "a Product with the same words",
          ["Mug, pine"],
          "existing",
          "Mug, pine",
        ],
      ])(
        "saves %s for an item the page links nowhere, and asks nobody",
        async (_, known, choice, name) => {
          const item = await itemized(["Pine mug"], {
            page: transactionPage(),
          });
          const codes = [];
          for (const one of known) codes.push(await stocked(item.home, one));
          expect(
            reasons(
              await item.link([
                {
                  expenseShortcode: item.code,
                  choices: [
                    choice === "create" ? newMug : { existing: codes[0]! },
                  ],
                },
              ]),
            ),
          ).toEqual(["applied"]);
          expect(
            await q()
              .select({ name: product.name, code: product.shortcode })
              .from(product),
          ).toEqual([{ name, code: await linkOf(item.code) }]);
          expect(await questions(item.home)).toEqual([]);
          // A page without its listing teaches none.
          expect(await q().$count(browserProductEvidence)).toBe(0);
        },
      );

      describe("telling the member's phone", () => {
        /** Sends what is due, and returns what this member's phone shows. */
        const send = async (token: string) => {
          await q()
            .update(deviceAlertDelivery)
            .set({ availableAt: new Date(0) });
          const sent: { title: string; body: string; entityId?: string }[] = [];
          await dispatchBackgroundAlerts(ctx.db, {
            credentials: await syntheticApnsCredentials(),
            transport: async ({ pushToken, body }) => {
              expect(pushToken).toBe(token);
              const { aps, entityId } = JSON.parse(body);
              sent.push({ ...aps.alert, entityId });
              return { status: 200, reason: null };
            },
          });
          return sent;
        };
        const withPhone = async (item: Pick<Item, "home">) => {
          const { userId } = ctx.actor;
          await q()
            .insert(user)
            .values({ id: userId, name: "Member", email: "m@example.test" })
            .onConflictDoNothing();
          await insert(ctx.db, "ledgerParty", {
            kind: "member",
            name: "Synthetic housemate",
          });
          const { party } = item.home;
          return (await givePhone(ctx.db, { party, userId }, "a")).pushToken;
        };

        it("tells once what a Run its member started has asked", async () => {
          const item = await unsure();
          const token = await withPhone(item);
          await item.link(item.asked, "again");
          await item.link(item.asked, "and again");
          expect(await send(token)).toEqual([
            {
              title: "Cubby has a question",
              body: expect.stringContaining(
                "Cubby could not decide 2 things about this purchase",
              ),
              entityId: item.target.shortcode,
            },
          ]);
          await item.link(item.asked, "once more");
          expect(await send(token)).toEqual([]);
        });

        it("names several purchases in one notice, and tells an MCP client of each", async () => {
          const first = await itemized(["Pine mug", "Oak tray"], {
            page: orderPage("Pine mug\nOak tray", { links: [] }),
          });
          const { home } = first;
          const second = await itemized(["Pine mug"], {
            home,
            orderId: "1002",
            page: orderPage("Pine mug", { links: [] }, "1002"),
          });
          const token = await withPhone(first);
          const existing = await stocked(home, "Pine mug tall");
          for (const { link, code } of [first, second])
            await link([{ expenseShortcode: code, choices: [{ existing }] }]);
          await q().delete(deviceAlertDelivery);
          expect(await admitDailyQuestions(ctx.db)).toBe(true);
          expect(await send(token)).toEqual([
            {
              title: "Cubby has questions about 2 purchases",
              body: expect.any(String),
              entityId: undefined,
            },
          ]);

          let cursor = encodeEventCursor(
            "cubby.needs_you.opened",
            new Date(0),
            "",
          );
          const poll = async (id: string) => {
            const server = new McpServer(
              { name: "synthetic", version: "1.0.0" },
              { extensions: [createCubbyEventsExtension()] },
            );
            const handler = createMcpHandler(() => server, {
              legacy: "reject",
              responseMode: "json",
            });
            const client = new Client(
              { name: "synthetic", version: "1.0.0" },
              {
                versionNegotiation: { mode: { pin: "2026-07-28" } },
                jsonSchemaValidator: createMcpClientValidator(),
              },
            );
            await client.connect(
              new StreamableHTTPClientTransport(
                new URL("https://cubby.test/api/mcp"),
                {
                  fetch: (input, init) =>
                    handler.fetch(new Request(input, init)),
                },
              ),
            );
            const principal = fromPartial<Principal>({
              channel: "mcp",
              context: {
                db: ctx.db,
                actorContext: ctx.actor,
                currentParty: async () => ({ id }),
              },
            });
            const read = await withMcpPrincipal(principal, () =>
              client.request(
                {
                  method: "events/poll",
                  params: {
                    name: "cubby.needs_you.opened",
                    cursor,
                  },
                },
                z.looseObject({
                  cursor: z.string(),
                  events: z.array(
                    z.looseObject({
                      data: z.object({
                        prompt: z.string(),
                        primaryShortcode: z.string(),
                      }),
                    }),
                  ),
                }),
              ),
            );
            await client.close();
            cursor = read.cursor;
            return read.events.map(({ data }) => data);
          };
          expect(await poll(crypto.randomUUID())).toEqual([]);
          expect(await poll(home.party.id)).toEqual(
            [first, second].map(({ target }) => ({
              prompt: "Which Product is \u201CPine mug\u201D?",
              primaryShortcode: target.shortcode,
            })),
          );
          // Each comes once, and a purchase asked about again is news.
          expect(await poll(home.party.id)).toEqual([]);
          const { codes, code, link, target } = first;
          await updateExpense(ctx.db, code, { productId: existing }, ctx.actor);
          const tray = await stocked(home, "Oak tray tall");
          await link([
            { expenseShortcode: codes[1]!, choices: [{ existing: tray }] },
          ]);
          expect(await poll(home.party.id)).toEqual([
            {
              prompt: "Which Product is \u201COak tray\u201D?",
              primaryShortcode: target.shortcode,
            },
          ]);
        });

        it("says nothing about a question that was answered meanwhile", async () => {
          const item = await unsure();
          const token = await withPhone(item);
          await item.link(item.asked, "again");
          await over(item);
          const open = await questions(item.home, item.target);
          const mugQ = byTitle(open, "Pine mug");
          const trayQ = byTitle(open, "Oak tray");
          await answer(item.home, mugQ!.id, choiceOf(mugQ, "Use Blue mug"));
          await answer(item.home, trayQ!.id, choiceOf(trayQ, "Use Oak tray"));
          expect(await send(token)).toEqual([]);
          expect(
            await q().$count(
              deviceAlertDelivery,
              isNull(deviceAlertDelivery.acceptedAt),
            ),
          ).toBe(0);
        });
      });

      it("asks one question per item grouped under the purchase, and saves each answer", async () => {
        const item = await unsure();
        const { home, target, mug, tray, listedMug, namesake } = item;
        await item.link(item.asked, "again");
        const [summary, extraSummary] = await questions(home);
        expect(extraSummary).toBeUndefined();
        expect(summary).toMatchObject({
          clusterKey: `repair:${target.id}`,
          clusterCount: 2,
          primaryRef: { entity: "purchase", id: target.shortcode },
        });
        const open = await questions(home, target);
        expect(open).toHaveLength(2);
        const mugQ = byTitle(open, "Pine mug");
        const trayQ = byTitle(open, "Oak tray");
        expect(mugQ).toMatchObject({
          prompt: "Which Product is \u201CPine mug\u201D?",
          reason: "Blue mug already has this item's listing.",
          primaryRef: { entity: "purchase", id: target.shortcode },
          actions: [
            {
              kind: "repair_choice",
              label: "Use Blue mug",
              ref: { entity: "product", id: listedMug },
            },
            { kind: "repair_choice", label: "Add it as a new Product" },
            { kind: "repair_choice", label: "Leave it without a Product" },
          ],
        });
        expect(trayQ).toMatchObject({
          prompt: "Which Product is \u201COak tray\u201D?",
          reason: "There is already a Product with this name.",
          primaryRef: { entity: "purchase", id: target.shortcode },
          actions: [
            {
              kind: "repair_choice",
              label: "Use Oak tray",
              ref: { entity: "product", id: namesake },
            },
            { kind: "repair_choice", label: "Add it as a new Product" },
            { kind: "repair_choice", label: "Leave it without a Product" },
          ],
        });
        const guest = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Synthetic housemate",
        });
        expect(await questions({ party: guest })).toEqual([]);

        // The Run does not wait for the answers.
        await over(item);
        const mugResult = await answer(
          home,
          mugQ!.id,
          choiceOf(mugQ, "Use Blue mug"),
        );
        const trayResult = await answer(
          home,
          trayQ!.id,
          choiceOf(trayQ, "Use Oak tray"),
        );
        expect(mugResult.notice).toBe("Saved 1 answer.");
        expect(trayResult.notice).toBe("Saved 1 answer.");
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
        // The member answered and undid. A Run would say Cubby did.
        const changes = await q()
          .select({ action: auditLog.action, runId: auditLog.runId })
          .from(auditLog)
          .innerJoin(expense, eq(expense.id, auditLog.entityId))
          .where(
            and(
              inArray(expense.shortcode, [mug, tray]),
              eq(auditLog.action, "update"),
            ),
          );
        expect(changes.length).toBeGreaterThanOrEqual(4);
        expect(changes.every(({ runId }) => runId === null)).toBe(true);
      });

      it("leaves the question as it is when a later Run asks the same", async () => {
        const item = await unsure();
        const { home, target, asked, mug, tray, namesake } = item;
        const page = orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
          links: goods.links,
        });
        const stored = () =>
          q()
            .select()
            .from(needsYouQuestion)
            .orderBy(asc(needsYouQuestion.dedupeKey));
        const before = await stored();
        expect(before).toHaveLength(2);
        await over(item);

        const same = await repairRun(home, target, { page });
        expect(reasons(await same.link(asked))).toEqual([
          "needs_member",
          "needs_member",
        ]);
        expect(await stored()).toEqual(before);
        // The later Run still counts as one that asked.
        expect(await readRunAsks(ctx.db, same.run.id)).toHaveLength(2);
        await over(same);

        // Another listing for one item is new. The other item's question stays.
        await stocked(home, "Pine mug");
        const was = await questions(home, target);
        const moved = await repairRun(home, target, {
          page: {
            ...page,
            links: [listed(`${LISTING}-2`), goods.links[1]!],
          },
        });
        await moved.link(asked);
        const now = await questions(home, target);
        expect(now).toHaveLength(2);
        expect(byTitle(now, "Oak tray")).toEqual(byTitle(was, "Oak tray"));
        expect(byTitle(now, "Pine mug")!.id).toBe(byTitle(was, "Pine mug")!.id);
        expect(byTitle(now, "Pine mug")!.actions).not.toEqual(
          byTitle(was, "Pine mug")!.actions,
        );

        // Each answer is saved from the page of the Run that asked it.
        const mugQ = byTitle(now, "Pine mug");
        const trayQ = byTitle(now, "Oak tray");
        await answer(home, mugQ!.id, choiceOf(mugQ, "Add it as a new Product"));
        await answer(home, trayQ!.id, choiceOf(trayQ, "Use Oak tray"));
        expect(await linkOf(mug)).not.toBeNull();
        expect(await linkOf(tray)).toBe(namesake);
        for (const { id } of [item.run, moved.run]) {
          const [write, more] = await readRunRepairWrites(ctx.db, id);
          expect(more).toBeUndefined();
          await undoWrite(home, target.id, write!.receiptRef);
        }
        expect(await linkOf(mug)).toBeNull();
        expect(await linkOf(tray)).toBeNull();
      });

      it.each([
        ["Unheard Kiln", { create: {} }],
        ["Synthetic ceramics", { create: { brand: "Synthetic ceramics" } }],
      ])(
        "asks about a new Product of %s with only a brand it would get",
        async (brand, kept) => {
          const name = `${brand} pine mug`;
          const page = orderPage(name, {
            links: [listed(LISTING, name), listed(`${LISTING}-2`, name, "l2")],
          });
          const item = await itemized([name], { page });
          const { home, target, code } = item;
          const ask = (
            { link }: Pick<Item, "link">,
            choice: typeof kept | typeof newMug,
          ) => link([{ expenseShortcode: code, choices: [choice] }]);
          const stored = () => q().select().from(needsYouQuestion);
          expect(reasons(await ask(item, { create: { brand } }))).toEqual([
            "needs_member",
          ]);
          const before = await stored();
          expect(before).toMatchObject([
            { metadata: { repairAsk: { item: { choices: [kept] } } } },
          ]);
          await over(item);

          const later = await repairRun(home, target, { page });
          expect(reasons(await ask(later, kept))).toEqual(["needs_member"]);
          expect(await stored()).toEqual(before);

          const [question] = await questions(home);
          await answer(
            home,
            question!.id,
            choiceOf(question, "Add it as a new Product"),
          );
          const [made] = await q()
            .select({ brandId: product.brandId })
            .from(product)
            .where(eq(product.name, name));
          expect(made!.brandId !== null).toBe("brand" in kept.create);
        },
      );

      it("refreshes the question when the purchase leaves the first account", async () => {
        const item = await unsure(true);
        const { home, target, asked, tray, namesake } = item;
        await over(item);
        await q()
          .update(purchase)
          .set({ vendorAccountId: null, purchaserOverrideId: home.party.id })
          .where(eq(purchase.id, target.id));
        const later = await repairRun(home, target, {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        await later.link(asked);
        const open = await questions(home, target);
        const trayQ = byTitle(open, "Oak tray");
        await answer(home, trayQ!.id, choiceOf(trayQ, "Use Oak tray"));
        expect(await linkOf(tray)).toBe(namesake);
      });

      it("asks from the later Run when the first one is gone", async () => {
        const item = await unsure();
        const { home, target, asked, tray, namesake } = item;
        await over(item);
        await q()
          .update(run)
          .set({ deletedAt: new Date() })
          .where(eq(run.id, item.run.id));
        const later = await repairRun(home, target, {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        await later.link(asked);
        const open = await questions(home, target);
        const trayQ = byTitle(open, "Oak tray");
        await answer(home, trayQ!.id, choiceOf(trayQ, "Use Oak tray"));
        expect(await linkOf(tray)).toBe(namesake);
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

      it("says what a Run without a summary saved, until it is undone", async () => {
        const {
          home,
          target,
          run: ended,
          link,
          code,
        } = await itemized(["Pine mug"]);
        await link([{ expenseShortcode: code, choices: [newMug] }]);
        await reconcileSettledRun(ctx.db, {
          runId: ended.id,
          operationId: "settled",
          generation: ended.dispatchEventId,
        });
        const summary = async () => {
          const chrome = await readBrowserRunStatusForGrant(
            ctx.db,
            fromPartial({
              member: {
                userId: ctx.actor.userId,
                ledgerPartyId: ended.ledgerPartyId!,
              },
            }),
            ended.shortcode,
          );
          return chrome?.summary;
        };
        expect(await summary()).toBe("Linked 1 item");
        for (const { receiptRef } of await readRunRepairWrites(
          ctx.db,
          ended.id,
        ))
          await undoWrite(home, target.id, receiptRef);
        expect(await summary()).toBe(ended.notes);
      });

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
        const open = await questions(asked.home, asked.target);
        const mugQ = byTitle(open, "Pine mug");
        await answer(
          asked.home,
          mugQ!.id,
          choiceOf(mugQ, "Leave it without a Product"),
        );
        const again = await repairRun(asked.home, asked.target, {
          page: orderPage("Pine mug 8 oz\nPine mug 16 oz\nOak tray", {
            links: goods.links,
          }),
        });
        expect(reasons(await again.link(asked.asked))).toEqual([
          "held",
          "needs_member",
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
        ).toEqual(["needs_member"]);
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
          links ? "applied" : "needs_member",
        ]);
        const [question] = await questions(home);
        expect(question?.reason).toBe(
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
          reason:
            "Near this item, the page shows another size than Pine mug 8 oz has.",
          actions: [{ label: "Use Pine mug 8 oz" }, {}, {}],
        });
      });

      it("saves nothing when an item changed, and leaves the sibling open", async () => {
        const { home, target, mug, tray, listedMug, namesake } = await unsure();
        const open = await questions(home, target);
        const mugQ = byTitle(open, "Pine mug");
        const trayQ = byTitle(open, "Oak tray");
        const mugAnswer = choiceOf(mugQ, "Use Blue mug");
        const trayAnswer = choiceOf(trayQ, "Use Oak tray");
        await updateExpense(ctx.db, mug, { productId: namesake }, ctx.actor);
        await expect(answer(home, mugQ!.id, mugAnswer)).rejects.toThrow(
          "already been answered",
        );
        expect(await linkOf(tray)).toBeNull();
        // The sibling question stays open with its same answer.
        const [left] = await questions(home, target);
        expect(left).toMatchObject({
          id: trayQ!.id,
          prompt: "Which Product is \u201COak tray\u201D?",
        });
        await answer(home, left!.id, trayAnswer);
        expect(await linkOf(tray)).toBe(namesake);
        expect(await linkOf(mug)).not.toBe(listedMug);
        expect(await questions(home)).toEqual([]);
      });

      it("keeps the rest open, and remembers an item left alone", async () => {
        const item = await unsure();
        const { home, target, mug, asked, link, run: active } = item;
        const open = await questions(home, target);
        const mugQ = byTitle(open, "Pine mug");
        const trayQ = byTitle(open, "Oak tray");
        await answer(
          home,
          mugQ!.id,
          choiceOf(mugQ, "Leave it without a Product"),
        );
        const prompts = async () =>
          (await questions(home, target)).map(({ id, prompt }) => [id, prompt]);
        expect(await prompts()).toEqual([
          [trayQ!.id, "Which Product is \u201COak tray\u201D?"],
        ]);
        expect(reasons(await link(asked, "again"))).toEqual([
          "held",
          "needs_member",
        ]);
        expect(await prompts()).toEqual([
          [trayQ!.id, "Which Product is \u201COak tray\u201D?"],
        ]);
        await answer(
          home,
          trayQ!.id,
          choiceOf(trayQ, "Leave it without a Product"),
        );
        await link(asked, "third");
        expect(await prompts()).toEqual([]);
        expect(await linkOf(mug)).toBeNull();

        // What the store suggests is not new evidence. Another listing is.
        await reread(
          active,
          orderPage(
            "Pine mug 8 oz\nPine mug 16 oz\nOak tray\nPine mug rack 32 oz",
          ),
        );
        await link(asked, "fourth");
        expect(await prompts()).toEqual([]);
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
        expect(await prompts()).toEqual([]);
        await reread(active, {
          links: [listed(`${LISTING}-2`), goods.links[1]!],
        });
        await link(asked, "fifth");
        expect((await prompts()).map(([, prompt]) => prompt)).toEqual([
          "Which Product is \u201CPine mug\u201D?",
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
          const { home, target, tray, asked, link, run: active } = item;
          const pick = async (): Promise<[string, string]> => {
            const open = await questions(home, target);
            const trayQ = byTitle(open, "Oak tray")!;
            const id = trayQ.actions.find((one) =>
              one.label.startsWith(label),
            )!.id;
            return [trayQ.id, id];
          };
          const old = await pick();
          await change(item);
          await expect(answer(home, ...old)).rejects.toThrow(
            "changed since you opened this",
          );
          // Nor does it once another Run asked about what is there now.
          await link(asked, "again");
          await expect(answer(home, ...old)).rejects.toThrow(
            /Nothing was saved|no longer offered/,
          );
          expect(await linkOf(tray)).toBeNull();
          expect(await readRunRepairWrites(ctx.db, active.id)).toEqual([]);
          await answer(home, ...(await pick()));
          expect(await linkOf(tray)).toBe(
            label === "Use Oak tray" ? item.namesake : null,
          );
        },
      );

      it("drops a question it can no longer look at", async () => {
        const { home, target, tray, run: active } = await unsure();
        const open = await questions(home, target);
        const trayQ = byTitle(open, "Oak tray");
        await reread(active, { text: "Sign in" });
        const pick = choiceOf(trayQ, "Use Oak tray");
        await expect(answer(home, trayQ!.id, pick)).rejects.toThrow(
          "Nothing was saved. \u201COak tray\u201D: The page is not one complete order",
        );
        expect(await linkOf(tray)).toBeNull();
        expect(await questions(home, target)).toMatchObject([
          { prompt: "Which Product is \u201CPine mug\u201D?" },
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
        expect(question).toMatchObject({
          reason: "Several Products could be this item.",
          actions: [
            {
              label:
                "Use Pine syrup 16 oz. Near this item, the page shows another size than Pine syrup 16 oz has.",
            },
            { label: "Add it as a new Product" },
            { label: "Leave it without a Product" },
          ],
        });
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
        const yes = async (): Promise<[string, string]> => {
          const [question] = await questions(home);
          return [question!.id, question!.actions[0]!.id];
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
          expect(question!.reason).toContain(
            "The page links another item of this purchase to the same listing.",
          );
          await answer(home, question!.id, choiceOf(question, label));
          expect(await linkOf(codes[0]!)).not.toBeNull();
          expect(await q().$count(browserProductEvidence)).toBe(0);
        },
      );

      it("teaches no listing to one of two items with one title", async () => {
        const { home, target, codes, link } = await itemized([
          "Pine mug",
          "Pine mug",
        ]);
        const cup = await stocked(home, "Blue mug");
        await link(
          codes.map((expenseShortcode) => ({
            expenseShortcode,
            choices: [{ existing: cup }],
          })),
        );
        const open = await questions(home, target);
        expect(open).toHaveLength(2);
        for (const question of open)
          await answer(home, question.id, question.actions[0]!.id);
        expect(await Promise.all(codes.map(linkOf))).toEqual([cup, cup]);
        expect(await q().$count(browserProductEvidence)).toBe(0);
      });

      it("still links the second twin automatically once the first twin has a Product", async () => {
        const { home, codes, link } = await itemized(["Pine mug", "Pine mug"], {
          page: orderPage("Pine mug\nPine mug", { links: [] }),
        });
        const cup = await stocked(home, "Pine mug");
        await updateExpense(ctx.db, codes[0]!, { productId: cup }, ctx.actor);
        expect(
          reasons(
            await link([
              { expenseShortcode: codes[1]!, choices: [{ existing: cup }] },
            ]),
          ),
        ).toEqual(["applied"]);
        expect(await linkOf(codes[1]!)).toBe(cup);
        expect(await questions(home)).toEqual([]);
      });

      it("clears the shared flag when a later Run asks about a different listing", async () => {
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
        const sharedRun = await repairRun(home, target, {
          page: orderPage("Oak tray", {
            links: [listed(LISTING, "Oak tray")],
          }),
        });
        await sharedRun.link([
          { expenseShortcode: tray!, choices: [{ existing: board }] },
        ]);
        await over(sharedRun);
        const moved = `${LISTING}-unique`;
        const movedRun = await repairRun(home, target, {
          page: orderPage("Pine mug", { links: [listed(moved)] }),
        });
        await movedRun.link([
          { expenseShortcode: mug!, choices: [{ existing: cup }] },
        ]);
        const mugQ = byTitle(await questions(home, target), "Pine mug")!;
        await answer(home, mugQ.id, choiceOf(mugQ, "Use Blue mug"));
        expect(await linkOf(mug!)).toBe(cup);
        expect(await q().$count(browserProductEvidence)).toBe(1);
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
        expect(question).toMatchObject({
          reason: "The page prints another Product's code near this item.",
          actions: [
            { label: "Use Blue mug" },
            {
              label: "Use Red cup. Blue mug already has this item's listing.",
            },
            {},
            {},
          ],
        });
      });

      it.each([
        ["Use Blue mug", "in turn"],
        ["Add it as a new Product", "in turn"],
      ])(
        "teaches no listing two Runs saw on two items (%s, %s)",
        async (label) => {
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
          const open = await questions(home, target);
          const mugQ = byTitle(open, "Pine mug")!;
          const trayQ = byTitle(open, "Oak tray")!;
          const turns: [string, string][] = [
            [mugQ.id, choiceOf(mugQ, label)],
            [trayQ.id, choiceOf(trayQ, "Use Red cup")],
          ];
          for (const [turn, [questionId, actionId]] of turns.entries()) {
            // A Run that asks about the tray again changes nothing.
            await later.link(asked, `turn ${turn}`);
            await answer(home, questionId, actionId);
            expect(await q().$count(browserProductEvidence)).toBe(0);
          }
          expect(await linkOf(mug!)).not.toBeNull();
          expect(await linkOf(tray!)).toBe(board);
        },
      );

      it("drops what another read asked once the item is as it was left", async () => {
        const item = await unsure();
        const { home, target, asked, link, run: active } = item;
        const prompts = async () =>
          (await questions(home, target)).map(({ prompt }) => prompt);
        const leave = "Leave it without a Product";
        const open = await questions(home, target);
        const mugQ = byTitle(open, "Pine mug")!;
        const trayQ = byTitle(open, "Oak tray")!;
        await answer(home, mugQ.id, choiceOf(mugQ, leave));
        const read = async (href: string, requestKey: string) => {
          await reread(active, { links: [listed(href), goods.links[1]!] });
          await link(asked, requestKey);
          return (await prompts()).toSorted();
        };
        expect(await read(`${LISTING}-2`, "moved")).toEqual([
          "Which Product is \u201COak tray\u201D?",
          "Which Product is \u201CPine mug\u201D?",
        ]);
        const reopened = await questions(home, target);
        const reopenedMug = byTitle(reopened, "Pine mug")!;
        const old = choiceOf(reopenedMug, "Add it as a new Product");
        expect(await read(LISTING, "back")).toEqual([
          "Which Product is \u201COak tray\u201D?",
        ]);
        await expect(answer(home, reopenedMug.id, old)).rejects.toThrow(
          "already been answered",
        );

        // The last open question closes the cluster with it.
        await answer(home, trayQ.id, choiceOf(trayQ, leave));
        expect(await read(`${LISTING}-3`, "moved again")).toEqual([
          "Which Product is \u201CPine mug\u201D?",
        ]);
        expect(await read(LISTING, "back again")).toEqual([]);
      });

      it("keeps a listing edited while its undo waited", async () => {
        const item = await itemized(["Oak tray"]);
        const { home, target, code, link, run: active } = item;
        const namesake = await stocked(home, "Oak tray");
        await link([{ expenseShortcode: code, choices: [newMug] }]);
        const [question] = await questions(home);
        await answer(home, question!.id, choiceOf(question, "Use Oak tray"));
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
        await answer(home, question!.id, choiceOf(question, "Use Oak tray"));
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
          expect(question!.reason).not.toContain("looks like the same item");
          expect(question!.actions[0]!.ref!.id).toBe(named);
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
        const open = await questions(item.home, item.target);
        const trayQ = byTitle(open, "Oak tray")!;
        const picked = choiceOf(trayQ, "Use Oak tray");
        await change(item);
        expect(await questions(item.home)).toEqual([]);
        await expect(answer(item.home, trayQ.id, picked)).rejects.toThrow(
          "already been answered",
        );
      });

      it("adds a new Product, and obeys the household's stop", async () => {
        const { home, target, mug, tray, run: active } = await unsure();
        const open = await questions(home, target);
        const mugQ = byTitle(open, "Pine mug")!;
        const trayQ = byTitle(open, "Oak tray")!;
        const create = choiceOf(mugQ, "Add it as a new Product");
        await setRepairWritesSwitch(ctx.db, { enabled: false });
        await expect(answer(home, mugQ.id, create)).rejects.toThrow("stopped");
        const leave = "Leave it without a Product";
        await answer(home, trayQ.id, choiceOf(trayQ, leave));
        expect(await linkOf(tray)).toBeNull();
        await setRepairWritesSwitch(ctx.db, { enabled: true });
        await answer(home, mugQ.id, create);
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
          expect(question!.reason).toContain("Another page is already saved");
          expect(question!.actions[0]!.label).toContain(
            "replace the saved page",
          );
          expect([await row(), await stateOf(target.id)]).toEqual(before);

          // Yes was about that page. Another one saved since closes it.
          const setPage = (detailUrl: string) =>
            q().update(browserOrderLocator).set({ detailUrl });
          await setPage(`https://${HOST}/newer/1001`);
          expect(await questions(home)).toEqual([]);
          await expect(
            answer(home, question!.id, question!.actions[0]!.id),
          ).rejects.toThrow("already been answered");
          await setPage(`https://${HOST}/old/1001`);

          await answer(home, question!.id, question!.actions[0]!.id);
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
        const [replace] = question!.actions;
        await answer(home, question!.id, replace!.id);
        const [write] = await readRunRepairWrites(ctx.db, other.run.id);
        await undoWrite(home, target.id, write!.receiptRef);
        expect(await savePage({ requestKey: "again" })).toMatchObject({
          reason: "already_done",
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
        expect(await saving.result).toMatchObject({ reason: "wrong_target" });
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
        expect(reasons(await first.link(asked))).toEqual(["needs_member"]);
        const [question] = await questions(home);
        expect(question!.reason).toBe(
          "Pine mug, boxed looks like the same item, but its store page isn't saved yet.",
        );
        expect(question!.actions.map(({ ref }) => ref?.id)).toEqual([
          coded,
          named,
          undefined,
          undefined,
        ]);
        await over(first);
        await answer(home, question!.id, question!.actions[0]!.id);

        const second = await buy("TEST-1003");
        expect(
          reasons(
            await second.link([
              { expenseShortcode: second.code, choices: [{ existing: coded }] },
            ]),
          ),
        ).toEqual(["applied"]);
      });

      describe("an item whose title was linked before", () => {
        const TITLE = "Tall pine mug, glazed";
        const NEXT = "TEST-1003";
        /** Its Product, and another order of the same title. The page links a
         * listing only when it is given one. */
        const bought = async (title = TITLE, items = 1) => {
          const home = await household();
          const known = await stocked(home, "Pine mug");
          const buy = (orderId: string, more = "", listing?: string) =>
            itemized(orderId === NEXT ? Array(items).fill(title) : [title], {
              home,
              orderId,
              page: orderPage(
                `${title}${more}`,
                listing ? { links: [listed(listing, title)] } : {},
                orderId,
              ),
            });
          const linked = async (orderId: string, existing = known) => {
            const { code, target } = await buy(orderId);
            const [item] = await q()
              .select({ id: product.id })
              .from(product)
              .where(eq(product.shortcode, existing));
            await q()
              .update(expense)
              .set({ productId: item!.id })
              .where(eq(expense.shortcode, code));
            return { code, target, productId: item!.id };
          };
          return { home, known, buy, linked };
        };
        const link = async (item: Item, choice: object) => {
          const [line] = (
            await item.link([
              { expenseShortcode: item.code, choices: [choice as never] },
            ])
          ).lines;
          return line!;
        };

        it("asks once, then links the next one, until that is undone", async () => {
          const { home, known, buy } = await bought();
          const first = await buy("TEST-1002");
          expect(await link(first, { existing: known })).toMatchObject({
            reason: "needs_member",
          });
          const [question] = await questions(home);
          await over(first);
          await answer(home, question!.id, question!.actions[0]!.id);

          // Also when the Run would add it as a new Product.
          const second = await buy("TEST-1003");
          const saved = await link(second, newMug);
          expect(saved).toMatchObject({
            status: "applied",
            created: false,
            productShortcode: known,
          });
          await over(second);
          await undoWrite(
            home,
            second.target.id,
            (saved as { receiptRef: string }).receiptRef,
          );
          const third = await buy("TEST-1004");
          expect(await link(third, { existing: known })).toMatchObject({
            reason: "needs_member",
          });
        });

        it("saves the listing when the Product has none at the store", async () => {
          const { home, known, buy, linked } = await bought();
          await linked("TEST-1002");
          // A name of only dots could be the start of any title.
          const { code } = await linked(
            "TEST-1005",
            await stocked(home, "Oak mug"),
          );
          await q()
            .update(expense)
            .set({ name: "..." })
            .where(eq(expense.shortcode, code));
          const next = await buy("TEST-1003", "", LISTING);
          expect(await link(next, { existing: known })).toMatchObject({
            status: "applied",
          });
          expect(
            await q()
              .select({ url: browserProductEvidence.url })
              .from(browserProductEvidence)
              .where(eq(browserProductEvidence.ledgerPartyId, home.party.id)),
          ).toEqual([{ url: LISTING }]);
        });

        it.each<
          [
            string,
            (
              item: Awaited<ReturnType<typeof bought>> & {
                first: { target: { id: Item["target"]["id"] } };
              },
            ) => Promise<unknown>,
            {
              title?: string;
              more?: string;
              listing?: string;
              items?: number;
            }?,
          ]
        >([
          [
            "it also meant another Product",
            async ({ home, linked }) =>
              linked("TEST-1005", await stocked(home, "Oak mug")),
          ],
          [
            "another Product has that name",
            async ({ home }) => stocked(home, TITLE),
          ],
          [
            "the Product has another listing at the store",
            async ({ home, known }) =>
              keepAddress(home, known, `${LISTING}-old`, {
                seen: home.vendor.id,
              }),
            { listing: LISTING },
          ],
          [
            "the page shows another size",
            async ({ known }) =>
              q()
                .update(product)
                .set({ size: "16 oz" })
                .where(eq(product.shortcode, known)),
            { more: "\nSize: 8 oz" },
          ],
          [
            "that listing is on another address of the store",
            async ({ home, known }) =>
              keepAddress(home, known, `https://www.${HOST}/items/old-mug`, {
                seen: home.vendor.id,
              }),
            { listing: LISTING },
          ],
          [
            "a sister store has another listing of the Product",
            async ({ home, known }) => {
              const { id } = await storeBeside(home, true);
              await keepAddress(
                home,
                known,
                "https://wholefoodsmarket.com/items/old-mug",
                { seen: id },
              );
            },
            { listing: LISTING },
          ],
          ...[
            "Color: Blue",
            "Model Number: BL-200",
            "Scent\nLavender",
            "Large",
          ].map((more): [string, () => Promise<void>, object] => [
            `the page adds "${more}", which the Product lacks`,
            async () => {},
            { more: `\n${more}` },
          ]),
          [
            "another item of the order has that title, also a linked one",
            async () => {},
            { items: 2 },
          ],
          [
            "the Product's name has nothing of the title",
            async ({ known }) =>
              q()
                .update(product)
                .set({ name: "Sourdough bread" })
                .where(eq(product.shortcode, known)),
          ],
          [
            "a mail's cut title meant another Product",
            async ({ home, linked }) => {
              const { code } = await linked(
                "TEST-1005",
                await stocked(home, "Oak mug"),
              );
              await q()
                .update(expense)
                .set({ name: "Tall pine mug, gl..." })
                .where(eq(expense.shortcode, code));
            },
          ],
          [
            "it was bought at another store",
            async ({ home, first }) => {
              const { id } = await storeBeside(home);
              await q()
                .update(purchase)
                .set({ vendorId: id })
                .where(eq(purchase.id, first.target.id));
            },
          ],
          ["the title is too short", async () => {}, { title: "Mug" }],
        ])("still asks when %s", async (_, change, given = {}) => {
          const before = await bought(given.title, given.items);
          const first = await before.linked("TEST-1002");
          await change({ ...before, first });
          const next = await before.buy(NEXT, given.more, given.listing);
          const [code, other] = next.codes.toReversed();
          if (other)
            await q()
              .update(expense)
              .set({ productId: first.productId })
              .where(eq(expense.shortcode, other));
          const item = { ...next, code: code! };
          expect(await link(item, { existing: before.known })).toMatchObject({
            reason: "needs_member",
          });
        });
      });

      it("shows no question about an item that a later Run linked", async () => {
        const { home, target, code, link, ...first } = await itemized();
        const existing = await stocked(home, "Pine mug");
        const asked = [{ expenseShortcode: code, choices: [{ existing }] }];
        expect(reasons(await link(asked))).toEqual(["needs_member"]);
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
          reason: "needs_member",
          detail: expect.stringContaining("Cubby has asked the member."),
        });
        const [question] = await questions(home);
        expect(question).toMatchObject({
          prompt: "Is this the order for this purchase?",
          reason: "Nothing saved ties this order to this purchase.",
          actions: [
            { label: "Yes, save this order's number and page" },
            { label: "No, leave the purchase as it is" },
          ],
        });
        const [yes] = question!.actions;
        const before = await stateOf(target.id);
        await over(active);
        const followUps = () =>
          q()
            .select({ input: run.input, trigger: run.trigger })
            .from(run)
            .where(ne(run.id, active.run.id));
        expect(await answer(home, question!.id, yes!.id)).toMatchObject({
          notice: "Saved 1 answer. Cubby is reading the order for its items.",
        });
        const [followUp, ...more] = await followUps();
        expect(more).toEqual([]);
        expect(followUp).toMatchObject({
          trigger: "manual",
          input: {
            mode: "repair",
            purchaseShortcode: target.shortcode,
            initialUrl: expect.stringContaining(HOST),
          },
        });
        await expect(answer(home, question!.id, yes!.id)).rejects.toThrow(
          "already been answered",
        );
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
        expect(again!.reason).toContain("undone or declined");
        const no = again!.actions[1]!.id;
        await answer(home, again!.id, no);
        expect(await readRunAsks(ctx.db, active.run.id)).toHaveLength(1);
        expect(await save("after no")).toMatchObject({ reason: "held" });
        expect(await followUps()).toHaveLength(1);
        expect(await questions(home)).toEqual([]);
      });

      it("does not itemize an order the member said is not this purchase", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target);
        await active.savePage({ requestKey: "page" });
        const [question] = await questions(home);
        await answer(home, question!.id, question!.actions[1]!.id);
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
  });
});
