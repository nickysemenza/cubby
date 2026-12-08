import { buildActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision, recordKey, scopeState } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceTransactionRecord } from "~/server/db/schema";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import * as kernelApi from "~/server/kernel/api";
import { recordSubject } from "~/server/kernel/declare";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { updatePurchase } from "./purchase";

const EDIT = {
  defaultProjectId: null,
  orderId: "ORD-HELD-1",
  statedTotal: 12.4,
  notes: "Synthetic label order",
};

// A member's field edits on a Purchase apply in the same call even while its
// owning purchaseEvent scope holds on an evidence gap. An edit the kernel could
// not run now is refused, and a field the write left unchanged is never echoed
// as applied.
describe("member edits on a held Purchase", () => {
  const ctx = withTestDb("mcp");

  /**
   * A statement-booked Purchase with a default Project, then a payment-free
   * order capture targeting it: settlement proof is missing, so the bank scope
   * that owns the Purchase holds on a gap.
   */
  const heldPurchase = async () => {
    const q = repositoryQueries(ctx.db);
    const { party: member, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      {
        vendor: {
          name: "Synthetic Label Service",
          orderEvidence: "online_account",
        },
      },
    );
    const vendorAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: member.id,
    });
    const account = (
      await createRepoEntity(ctx, "financialAccount", {
        name: "Synthetic Card",
        ledgerPartyId: parseShortcodeFor("ledgerParty", member.shortcode),
        identity: { kind: "credit_card" as const, network: "visa" as const },
        cardNumbers: [
          {
            last4: "4242",
            kind: "primary" as const,
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      })
    ).output;
    const providerTxId = `syn-tx-${crypto.randomUUID()}`;
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-statement.csv",
          fingerprint: `syn-fp-${crypto.randomUUID()}`,
          dateKind: "transaction",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: "Synthetic Card",
            statementDate: "2026-10-14",
            providerAmount: -12.4,
            merchant: "Synthetic Label Service",
            rawDescription: "SYNTHETIC LABEL SERVICE",
            sourceCategory: "Shipping",
            providerTransactionId: providerTxId,
            providerAccountId: "synthetic-card",
            providerData: { id: providerTxId, account_id: "synthetic-card" },
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [observation] = await q.select().from(sourceTransactionRecord);
    const booked = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: account.id,
        application: { action: "book", kindOverride: "purchase" },
      }),
    );
    expect(booked.status).toBe("applied");
    const [row] = await q.select().from(purchase).where(notDeleted(purchase));
    const shortcode = parseShortcodeFor("purchase", row!.shortcode);
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic shipping project",
    });
    await updatePurchase(
      ctx.db,
      shortcode,
      { defaultProjectId: parseShortcodeFor("project", project.shortcode) },
      ctx.actor,
    );
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: shortcode,
            source: { externalKey: "labels:ORD-HELD-1" },
            orderId: "ORD-HELD-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 12.4,
            lines: [
              {
                title: "Synthetic shipping label",
                amount: 12.4,
                lineKind: "principal",
                costType: "services",
              },
            ],
            payments: [],
          },
        ],
      }),
    );
    await kernelApi.runProductionKernel(ctx.db, { budgetMs: 15_000 });
    const [owner] = await q
      .select()
      .from(recordKey)
      .where(
        and(eq(recordKey.entity, "purchase"), eq(recordKey.entityId, row!.id)),
      );
    expect(owner).toMatchObject({ scopeKind: "purchaseEvent" });
    const gaps = async () =>
      (
        await q
          .select({ gaps: scopeState.gaps })
          .from(scopeState)
          .where(
            and(
              eq(scopeState.scopeKind, "purchaseEvent"),
              eq(scopeState.scopeKey, owner!.scopeKey),
            ),
          )
      ).flatMap((state) => state.gaps);
    expect(await gaps()).not.toEqual([]);
    const saved = async () =>
      (await q.select().from(purchase).where(eq(purchase.id, row!.id)))[0];
    expect(await saved()).toMatchObject({ defaultProjectId: project.id });
    const decisions = async () =>
      (
        await q
          .select({ id: decision.id })
          .from(decision)
          .where(eq(decision.subject, recordSubject("purchase", row!.id)))
      ).length;
    return { shortcode, owner: owner!, project, gaps, saved, decisions };
  };

  /** `entity` update as an MCP token's member-session agent (`authenticate.ts`). */
  const mcpUpdate = (shortcode: string) => {
    const kernel = entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
      actorContext: buildActorContext(ctx.actor.userId, "mcp", {
        agentId: "member-session:synthetic-client",
      }),
    });
    return callMcpTool(
      createMcpServer(),
      "entity",
      {
        action: "update",
        input: { entity: "purchase", id: shortcode, data: EDIT },
      },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
  };

  it("applies the edit at once while the owning scope holds on a gap", async () => {
    const held = await heldPurchase();

    const response = await mcpUpdate(held.shortcode);

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      item: EDIT,
      appliedFields: Object.keys(EDIT),
    });
    expect(await held.saved()).toMatchObject({
      defaultProjectId: null,
      orderId: "ORD-HELD-1",
      statedTotal: 1240n,
      notes: "Synthetic label order",
    });
    expect(await held.gaps()).not.toEqual([]);
  });

  it("refuses an edit while another worker holds the owning scope", async () => {
    const held = await heldPurchase();
    // The background runner holds a live lease on the held scope it revisits,
    // so this call's in-transaction visit cannot claim it.
    await repositoryQueries(ctx.db).execute(sql`
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "availableAt", "admittedAt", "claimToken", "claimDeadline", "claimedSeq")
      VALUES (${"purchaseEvent"}, ${held.owner.scopeKey}, ${"money"}, 1, 'follow-up', now(), now(), gen_random_uuid(), now() + interval '1 minute', 1)
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
        "claimToken" = excluded."claimToken", "claimDeadline" = excluded."claimDeadline"`);
    const decided = await held.decisions();

    const response = await mcpUpdate(held.shortcode);

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(
      "edit was not applied because its purchase event is busy reconciling",
    );
    expect(await held.saved()).toMatchObject({
      defaultProjectId: held.project.id,
      orderId: null,
      statedTotal: null,
      notes: null,
    });
    // No Decision is left behind to apply later without the member knowing.
    expect(await held.decisions()).toBe(decided);
  });

  it("names fields a write left unchanged instead of echoing them as applied", async () => {
    const held = await heldPurchase();
    // A visit that reports success without publishing the edit.
    const reconcile = vi
      .spyOn(kernelApi, "reconcileMemberMutation")
      .mockImplementation(async (_db, scopes) =>
        scopes.map((scope) => ({ scope, status: "applied", gaps: [] })),
      );

    const response = await mcpUpdate(held.shortcode);
    reconcile.mockRestore();

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      appliedFields: [],
      sideEffects: {
        warnings: [
          "Purchase defaultProjectId, orderId, statedTotal, notes did not change to the submitted values.",
        ],
      },
    });
    expect(await held.saved()).toMatchObject({
      defaultProjectId: held.project.id,
      orderId: null,
    });
  });
});
