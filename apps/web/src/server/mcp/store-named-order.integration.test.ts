/**
 * Failure: Pi claims a mail that prints an order's number with the store's
 * name, prepares it, and every commit and link to that order is refused.
 */
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import { claimMailImportWork } from "~/domains/purchase-import/server/operations/mail-import-claim";
import {
  mailSource,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { syntheticMailImportRun } from "~/domains/purchase-import/server/service/gmail/execution.fixtures";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { getDb } from "~/server/db/helpers/core";
import { email, purchase, run } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { callMcpTool } from "../testing/mcp-test-utils";
import { createMcpServer } from "./server";

const BARE = "864213";
// The fixture's store is "Synthetic service merchant".
const NAMED = `SYNTHETICSERVICEMERCHANT-${BARE}`;

describe("Pi's mail of an order that has the other number", () => {
  const ctx = withTestDb("mcp");

  async function world() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const mailboxId = "synthetic-mailbox";
    /** A mail that prints `printed`, claimed by a Run the member started. */
    const claim = async (messageId: string, printed: string) => {
      const bodyText = `${messageId}\nOrder number: ${printed}\nPaper lantern $8.00\nOrder total $8.00`;
      const retained = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        subject: "Order confirmation",
        checksum: await sha256Hex(bodyText),
        bodyText,
      });
      const runId = await syntheticMailImportRun(ctx.db, ctx.actor, {
        mailboxId,
      });
      const generation = crypto.randomUUID();
      await getDb(ctx.db)
        .update(run)
        .set({
          input: {
            kind: "mail_research",
            sources: [
              { orderMailId: retained.id, checksum: retained.rawChecksum },
            ],
          },
          trigger: "foreground",
          dispatchEventId: generation,
          status: "running",
          ledgerPartyId: party.id,
        })
        .where(eq(run.id, runId));
      await getDb(ctx.db)
        .update(email)
        .set({ runId, status: "researching" })
        .where(eq(email.id, retained.emailId));
      const work = await claimMailImportWork(ctx.db, runId);
      await insertOperation(getDb(ctx.db), {
        runId,
        operationId: "claim",
        kind: "claim_next_work",
        inputFingerprint: "synthetic",
        state: "completed",
        result: work,
      });
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const call = async (action: string, input: AgentToolArguments) => {
        const result = await callMcpTool(
          createMcpServer(),
          "purchase_import",
          {
            action,
            input,
            _runExecution: { runId, operationId: action, generation },
          },
          {
            ...context,
            actorContext: {
              ...context.actorContext,
              channel: "mcp" as const,
              agentId: "pi:synthetic-model",
              runId,
            },
          },
          {
            purchaseAgent: {
              runId,
              grantId: grant!.id,
              generation,
              passToken: crypto.randomUUID(),
            },
          },
        );
        // oxlint-disable-next-line vitest/valid-expect -- Assertion label for MCP tool check.
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return result.structuredContent;
      };
      const order = async (orderId: string) => {
        await call("prepare", {
          orders: [
            {
              itemOperationId: "item",
              stableOrderId: "order",
              evidenceChecksum: retained.rawChecksum,
              extractionRevision: "synthetic",
              lineIds: ["line"],
              vendorId: vendor.shortcode,
              source: mailSource(retained),
              extraction: {
                status: "ready",
                candidate: {
                  orderId,
                  orderedAt: "2026-09-20T18:00:00Z",
                  merchant: vendor.name,
                  currency: "USD",
                  printedGrandTotal: 8,
                  lines: [
                    {
                      title: "Paper lantern",
                      amount: 8,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                },
              },
            },
          ],
        });
        return call("commit", {
          prepareOperationId: "prepare",
          defaultTrade: "other",
          resolutions: [
            {
              stableOrderId: "order",
              stableLineId: "line",
              resolution: { kind: "expense_only" },
            },
          ],
        });
      };
      const link = (purchaseId: string) =>
        call("mail_resolve", {
          mailboxId,
          messageId,
          checksum: retained.rawChecksum,
          disposition: {
            kind: "linked",
            purchaseIds: [purchaseId],
            event: "confirmation",
          },
        });
      const linked = async () =>
        (await readEmailPurchaseAssociations(ctx.db, retained.emailId)).map(
          ({ shortcode }) => shortcode,
        );
      return { work, order, link, linked };
    };
    const first = async (orderId: string) => {
      await (await claim("first", orderId)).order(orderId);
      const [booked] = await getDb(ctx.db).select().from(purchase);
      return booked!;
    };
    return { claim, first };
  }

  it.each([
    [BARE, NAMED, "as the claim names it", BARE],
    [BARE, NAMED, "as the mail prints it", NAMED],
    [NAMED, BARE, "as the claim names it", NAMED],
    [NAMED, BARE, "as the mail prints it", BARE],
  ])(
    "imports into %s a mail that prints %s, %s",
    async (held, printed, _, orderId) => {
      const { claim, first } = await world();
      const booked = await first(held);
      const { work, order, linked } = await claim("second", printed);
      expect(await order(orderId)).toMatchObject({
        items: [{ purchaseId: booked.shortcode }],
      });
      expect(await linked()).toEqual([booked.shortcode]);
      expect(work).toMatchObject({
        known: {
          orderIds: [held],
          linkablePurchaseIds: [booked.shortcode],
        },
      });
      expect(await getDb(ctx.db).select().from(purchase)).toMatchObject([
        { id: booked.id, orderId: held },
      ]);
    },
  );

  it.each([
    [BARE, NAMED],
    [NAMED, BARE],
  ])("links to %s a mail that prints %s", async (held, printed) => {
    const { claim, first } = await world();
    const booked = await first(held);
    const { link, linked } = await claim("second", printed);
    await link(booked.shortcode);
    expect(await linked()).toEqual([booked.shortcode]);
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
  });

  it("offers no order whose number has another prefix", async () => {
    const { claim, first } = await world();
    await first(BARE);
    expect((await claim("second", `RMA-${BARE}`)).work).toMatchObject({
      known: { orderIds: [`RMA-${BARE}`], linkablePurchaseIds: [] },
    });
  });
});
