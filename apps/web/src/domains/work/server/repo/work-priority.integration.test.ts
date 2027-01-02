import { buildActorContext } from "@cubby/schemas/context";
import type { ScoredEntity } from "@cubby/schemas/data-quality";
import {
  parseEntityId,
  userId,
  type LedgerPartyId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  WORK_PRIORITY_BOOST_REASON,
  workOutcomeKey,
  type WorkOutcome,
  type WorkPriorityInput,
} from "@cubby/schemas/work-priority";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  closeNeedsYouQuestions,
  markNeedsYouAnswered,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import { reconcileSettledRun } from "~/domains/purchase-import/server/operations/run-review";
import { rankPurchaseRepairs } from "~/domains/retailer-capture/server/repo/purchase-repair-priority";
import { workQueueHandlers } from "~/domains/work/server/operations/work-queue.server";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  dataExceptionRecord,
  decision,
  entityLink,
  expense,
  ledgerParty,
  needsYouQuestion,
  product,
  qualitySnapshot,
} from "~/server/db/schema";
import {
  prepareQualityPublications,
  publishQualitySnapshots,
} from "~/server/generic/data-quality/repo/stored";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { memberSessionAgent } from "~/server/lib/member-actor";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  boostedWorkRecordIdsSql,
  mutateWorkPriority,
  readWorkPriorities,
  workLedgerPrioritiesSql,
  workPrioritySubject,
  workPrioritySubjectSql,
} from "./work-priority";

describe("Work priority persistence, permissions, lifecycle and inheritance", () => {
  const ctx = withTestDb();
  let vendorSeq = 0;

  const publish = async (kind: ScoredEntity, entityId: string) =>
    publishQualitySnapshots(ctx.db, {
      kind,
      ids: [entityId],
      rows: await prepareQualityPublications(ctx.db, kind, [entityId]),
    });

  const ledgerModes = async (memberId: LedgerPartyId) =>
    (
      await getDb(ctx.db).execute<{
        shortcode: string;
        check: string | null;
        mode: string;
      }>(workLedgerPrioritiesSql(memberId))
    ).rows;

  const priorityDecisions = (memberId: LedgerPartyId) =>
    getDb(ctx.db)
      .select({ value: decision.value, slot: decision.slot })
      .from(decision)
      .where(eq(decision.subject, workPrioritySubject(memberId)));

  const setupMembers = async () => {
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const userBId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: userBId,
      name: "Synthetic Member B",
      email: "member-b@example.test",
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
      userId: userBId,
    });
    const actorA = buildActorContext(ctx.actor.userId, "web");
    const actorB = buildActorContext(userBId, "web");
    return { memberA, memberB, actorA, actorB, userBId };
  };

  const callPriorityOp = async (
    actorUserId: UserId,
    input: WorkPriorityInput,
    options?: {
      channel?: "web" | "mcp" | "system";
      agentId?: string;
      oauthClientId?: string;
      runId?: string;
    },
  ) => {
    const base = createTestRequestContext(ctx.db, {
      auth: { userId: actorUserId },
    });
    const actorContext = buildActorContext(
      actorUserId,
      options?.channel ?? "web",
      {
        agentId: options?.agentId,
        oauthClientId: options?.oauthClientId,
        runId: options?.runId ? parseEntityId("run", options.runId) : undefined,
      },
    );
    const reqCtx = requireActor({
      ...base,
      actorContext,
    });
    return workQueueHandlers.operations.priority({
      data: input,
      request: {
        principal: systemPrincipal(reqCtx),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
  };

  const createUnitemizedPurchase = async (
    ownerPartyId: LedgerPartyId,
    overrides?: { displayLabel?: string; date?: string },
  ) => {
    vendorSeq += 1;
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Goods Store ${vendorSeq}`,
      itemizationExpectation: "required",
    });
    const vendorAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: ownerPartyId,
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vendorAccount.id,
      displayLabel: overrides?.displayLabel ?? "Synthetic Order",
      date: overrides?.date ?? "2026-12-20",
    });
    return { vendor, vendorAccount, order };
  };

  it("enforces direct-member permissions, member visibility, and no existence leakage", async () => {
    const { memberA, memberB, actorA, userBId } = await setupMembers();
    const { order } = await createUnitemizedPurchase(memberA.id);

    // 1. Non-direct-member principals (system, delegated Run) are refused.
    const systemResult = await callPriorityOp(
      ctx.actor.userId,
      {
        id: order.shortcode,
        check: "purchase_itemization",
        intent: "boost",
        reason: "System should be refused",
        revision: null,
      },
      { channel: "system", agentId: "system" },
    );
    expect(systemResult).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });

    const runResult = await callPriorityOp(
      ctx.actor.userId,
      {
        id: order.shortcode,
        check: "purchase_itemization",
        intent: "boost",
        reason: "Delegated run should be refused",
        revision: null,
      },
      {
        channel: "mcp",
        agentId: "member-pi:task-1",
        runId: crypto.randomUUID(),
      },
    );
    expect(runResult).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });

    // 2. Member B cannot act on Member A's private Purchase (uniform error, no leak).
    const crossMemberResult = await callPriorityOp(userBId, {
      id: order.shortcode,
      check: "purchase_itemization",
      intent: "boost",
      reason: "Cross-member attempt",
      revision: null,
    });
    expect(crossMemberResult).toMatchObject({
      ok: false,
      error: { reason: "CONSTRAINT_VIOLATION" },
    });

    // 3. Member A cannot act on an inactive check on their own Purchase.
    const inactiveResult = await callPriorityOp(ctx.actor.userId, {
      id: order.shortcode,
      check: "product_image",
      intent: "boost",
      reason: "Inactive check on purchase",
      revision: null,
    });
    expect(inactiveResult).toMatchObject({
      ok: false,
      error: { reason: "CONSTRAINT_VIOLATION" },
    });

    // 4. Direct member via connected MCP session (ADR 0044) succeeds on canonical outcomeCheck.
    const boosted = await callPriorityOp(
      ctx.actor.userId,
      {
        id: order.shortcode,
        check: "purchase_itemization",
        intent: "boost",
        reason: "Need itemized lines for tax",
        revision: null,
      },
      {
        channel: "mcp",
        oauthClientId: "synthetic-mcp",
        agentId: memberSessionAgent("synthetic-mcp"),
      },
    );
    expect(boosted).toMatchObject({
      ok: true,
      data: {
        priority: {
          mode: "boost",
          reason: "Need itemized lines for tax",
        },
      },
    });
    if (!boosted.ok || !boosted.data.priority)
      throw new Error("Expected a Work priority revision");
    const { revision } = boosted.data.priority;
    const unauthorizedUndo = await callPriorityOp(userBId, {
      id: order.shortcode,
      check: "purchase_itemization",
      intent: "undo",
      revision,
    });
    expect(unauthorizedUndo).toMatchObject({
      ok: false,
      error: { reason: "CONSTRAINT_VIOLATION" },
    });
    const undone = await callPriorityOp(
      ctx.actor.userId,
      {
        id: order.shortcode,
        check: "purchase_itemization",
        intent: "undo",
        revision,
      },
      {
        channel: "mcp",
        oauthClientId: "synthetic-mcp",
        agentId: memberSessionAgent("synthetic-mcp"),
      },
    );
    expect(undone).toMatchObject({ ok: true, data: { priority: null } });

    // 5. Member B's read does NOT see Member A's priority, even on a shared Product.
    const sharedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Kettle",
    });
    const productOutcome: WorkOutcome = {
      id: sharedProduct.shortcode,
      check: "product_image",
    };
    const productBoost = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: sharedProduct.shortcode,
      check: "product_image",
      intent: "boost",
      reason: "Member A wants cover photo",
      revision: null,
    });
    expect(productBoost.priority?.mode).toBe("boost");

    const seenByA = await readWorkPriorities(ctx.db, memberA.id, [
      productOutcome,
    ]);
    const seenByB = await readWorkPriorities(ctx.db, memberB.id, [
      productOutcome,
    ]);
    expect(seenByA.get(workOutcomeKey(productOutcome))?.mode).toBe("boost");
    expect(seenByB.size).toBe(0);

    // workPrioritySubjectSql matches workPrioritySubject in Postgres.
    const [subjectRow] = await getDb(ctx.db)
      .select({ subject: workPrioritySubjectSql(ledgerParty.id) })
      .from(ledgerParty)
      .where(eq(ledgerParty.id, memberA.id));
    expect(subjectRow?.subject).toBe(workPrioritySubject(memberA.id));

    // Priority mutations NEVER create DataException waivers.
    const exceptions = await getDb(ctx.db)
      .select()
      .from(dataExceptionRecord)
      .where(eq(dataExceptionRecord.entityId, order.id));
    expect(exceptions).toHaveLength(0);
  });

  it("checks revisions and restores previous Move up decisions in order", async () => {
    const { memberA, actorA } = await setupMembers();
    const item = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Lamp",
    });
    const outcome: WorkOutcome = { id: item.shortcode, check: "product_image" };
    const mutate = (
      intent: WorkPriorityInput["intent"],
      revision: string | null,
      reason?: string,
    ) =>
      mutateWorkPriority(ctx.db, actorA, memberA.id, {
        ...outcome,
        intent,
        reason,
        revision,
      });

    const first = await mutate("boost", null, "First move up");
    const firstRevision = first.priority!.revision;
    expect(first.priority?.mode).toBe("boost");
    await expect(mutate("boost", null)).rejects.toMatchObject({
      reason: "RECORD_WORK_STALE",
    });

    const second = await mutate("boost", firstRevision);
    const secondRevision = second.priority!.revision;
    expect(secondRevision).not.toBe(firstRevision);
    expect(second.priority?.reason).toBe(WORK_PRIORITY_BOOST_REASON);
    expect(await ledgerModes(memberA.id)).toEqual([
      { shortcode: item.shortcode, check: "product_image", mode: "boost" },
    ]);
    await expect(mutate("undo", firstRevision)).rejects.toMatchObject({
      reason: "RECORD_WORK_STALE",
    });

    const restored = await mutate("undo", secondRevision);
    expect(restored.priority).toMatchObject({
      mode: "boost",
      reason: "First move up",
    });
    const restoredRevision = restored.priority!.revision;
    expect(restoredRevision).not.toBe(firstRevision);
    expect(
      (await readWorkPriorities(ctx.db, memberA.id, [outcome])).get(
        workOutcomeKey(outcome),
      ),
    ).toEqual(restored.priority);

    const cleared = await mutate("undo", restoredRevision);
    expect(cleared.priority).toBeNull();
    expect((await readWorkPriorities(ctx.db, memberA.id, [outcome])).size).toBe(
      0,
    );
    await expect(mutate("undo", restoredRevision)).rejects.toMatchObject({
      reason: "RECORD_WORK_STALE",
    });
    expect(
      (await priorityDecisions(memberA.id)).map(({ value }) => value),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "boost", reason: "First move up" }),
        expect.objectContaining({
          action: "boost",
          reason: WORK_PRIORITY_BOOST_REASON,
        }),
        expect.objectContaining({ action: "undo", reason: "First move up" }),
        expect.objectContaining({
          action: "undo",
          reason: "Undo priority change",
        }),
      ]),
    );
  });

  it("keeps reads write-free and clears boosts durably on verification or dismissal", async () => {
    const { memberA, actorA } = await setupMembers();
    const item = await insertWithShortcode(ctx.db, "product", {
      name: "",
    });
    await publish("product", item.id);

    const outcome: WorkOutcome = { id: item.shortcode, check: "product_name" };
    const key = workOutcomeKey(outcome);

    const boosted = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: item.shortcode,
      check: "product_name",
      intent: "boost",
      reason: "Fix product title",
      revision: null,
    });
    expect(boosted.priority?.mode).toBe("boost");
    expect(
      (await readWorkPriorities(ctx.db, memberA.id, [outcome])).get(key)?.mode,
    ).toBe("boost");

    // Pure read omits passed snapshot WITHOUT writing any Decision row.
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ checks: { product_name: "pass" } })
      .where(eq(qualitySnapshot.entityId, item.id));

    expect((await readWorkPriorities(ctx.db, memberA.id, [outcome])).size).toBe(
      0,
    );
    expect(await ledgerModes(memberA.id)).toEqual([]);
    expect(await priorityDecisions(memberA.id)).toHaveLength(1);

    // Publish a verified name and replay the same publication. Only one release is recorded.
    await getDb(ctx.db)
      .update(product)
      .set({ name: "Synthetic revised title" })
      .where(eq(product.id, item.id));
    await publish("product", item.id);
    await publish("product", item.id);
    expect(
      (await priorityDecisions(memberA.id)).map(({ value }) => value),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "expire" })]),
    );
    expect(await priorityDecisions(memberA.id)).toHaveLength(2);

    await getDb(ctx.db)
      .update(product)
      .set({ name: "" })
      .where(eq(product.id, item.id));
    await publish("product", item.id);
    expect((await readWorkPriorities(ctx.db, memberA.id, [outcome])).size).toBe(
      0,
    );

    // Dismiss clears the boost without writing DataException.
    const boosted2 = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: item.shortcode,
      check: "product_name",
      intent: "boost",
      reason: "Temporary boost",
      revision: null,
    });
    const dismissed = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      ...outcome,
      intent: "dismiss",
      reason: "Already reviewed",
      revision: boosted2.priority!.revision,
    });
    expect(dismissed.priority).toBeNull();
    expect((await readWorkPriorities(ctx.db, memberA.id, [outcome])).size).toBe(
      0,
    );
    const exceptions = await getDb(ctx.db)
      .select()
      .from(dataExceptionRecord)
      .where(eq(dataExceptionRecord.entityId, item.id));
    expect(exceptions).toHaveLength(0);
  });

  it("scopes boost to exact outcome (never sibling checks or unrelated records) while carrying purchase_itemization to linked Products and Shipments", async () => {
    const { memberA, actorA } = await setupMembers();
    const { order } = await createUnitemizedPurchase(memberA.id, {
      displayLabel: "Synthetic Desk Order",
    });
    const otherOrder = await createUnitemizedPurchase(memberA.id, {
      displayLabel: "Synthetic Unrelated Order",
    });
    const linkedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Desk Mat",
    });
    const unrelatedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Unrelated Mug",
    });
    const linkedShipment = await insertWithShortcode(ctx.db, "shipment", {
      purchaseId: order.id,
      name: "Synthetic Desk Parcel",
    });
    const unrelatedShipment = await insertWithShortcode(ctx.db, "shipment", {
      purchaseId: otherOrder.order.id,
      name: "Synthetic Unrelated Parcel",
    });

    const purchaseOutcome: WorkOutcome = {
      id: order.shortcode,
      check: "purchase_itemization",
    };
    const siblingSettlementOutcome: WorkOutcome = {
      id: order.shortcode,
      check: "settlement_reference",
    };
    const siblingPaperworkOutcome: WorkOutcome = {
      id: order.shortcode,
      check: "paperwork_mismatch",
    };
    const productOutcome: WorkOutcome = {
      id: linkedProduct.shortcode,
      check: "product_image",
    };
    const unrelatedProductOutcome: WorkOutcome = {
      id: unrelatedProduct.shortcode,
      check: "product_image",
    };
    const shipmentOutcome: WorkOutcome = {
      id: linkedShipment.shortcode,
      check: "carrier_tracking",
    };
    const unrelatedShipmentOutcome: WorkOutcome = {
      id: unrelatedShipment.shortcode,
      check: "carrier_tracking",
    };

    const boosted = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: order.shortcode,
      check: "purchase_itemization",
      intent: "boost",
      reason: "Track this desk order end to end",
      revision: null,
    });
    expect(boosted.priority?.mode).toBe("boost");

    const line = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: order.id,
      productId: linkedProduct.id,
      lineKind: "principal",
      name: "Synthetic Desk Mat",
      cost: 4200n,
      costType: "materials",
      date: "2026-12-20",
      productQuantity: 1,
    });
    await getDb(ctx.db).insert(entityLink).values({
      kind: "purchaseProduct",
      fromEntityId: order.id,
      fromKind: "purchase",
      toEntityId: linkedProduct.id,
      toKind: "product",
    });

    const question = {
      dedupeKey: `repair:${order.id}:test`,
      clusterKey: `repair:${order.id}`,
      kind: "triage_decision" as const,
      prompt: "Synthetic follow-up repair review",
      primaryEntity: "purchase",
      primaryEntityId: order.id,
      primaryShortcode: order.shortcode,
      memberPartyId: memberA.id,
      actions: [],
      metadata: { repairAsk: { slot: "order" } },
    };
    await upsertNeedsYouQuestion(ctx.db, question);

    await publish("purchase", order.id);
    const [published] = await getDb(ctx.db)
      .select({ checks: qualitySnapshot.checks })
      .from(qualitySnapshot)
      .where(eq(qualitySnapshot.entityId, order.id));
    expect(published?.checks.purchase_itemization).toBe("pass");

    const lineOutcome: WorkOutcome = {
      id: line.shortcode,
      check: "expense_product_resolution",
    };

    const resolved = await readWorkPriorities(ctx.db, memberA.id, [
      purchaseOutcome,
      siblingSettlementOutcome,
      siblingPaperworkOutcome,
      productOutcome,
      unrelatedProductOutcome,
      lineOutcome,
      shipmentOutcome,
      unrelatedShipmentOutcome,
    ]);

    // Exact boosted check + linked follow-up Product / Expense / Shipment are boosted.
    expect(resolved.get(workOutcomeKey(purchaseOutcome))?.mode).toBe("boost");
    expect(resolved.get(workOutcomeKey(productOutcome))).toMatchObject({
      mode: "boost",
      reason: "Track this desk order end to end",
      revision: `inherited:${boosted.priority!.revision}`,
    });
    expect(resolved.get(workOutcomeKey(lineOutcome))?.mode).toBe("boost");
    expect(resolved.get(workOutcomeKey(shipmentOutcome))?.mode).toBe("boost");

    // REGRESSION: sibling checks on the SAME Purchase & unrelated Product/Shipment MUST NOT inherit!
    expect(resolved.has(workOutcomeKey(siblingSettlementOutcome))).toBe(false);
    expect(resolved.has(workOutcomeKey(siblingPaperworkOutcome))).toBe(false);
    expect(resolved.has(workOutcomeKey(unrelatedProductOutcome))).toBe(false);
    expect(resolved.has(workOutcomeKey(unrelatedShipmentOutcome))).toBe(false);

    // workLedgerPrioritiesSql returns exact Purchase row + NULL-check inherited rows ONLY for linked children.
    expect(await ledgerModes(memberA.id)).toEqual(
      expect.arrayContaining([
        {
          shortcode: order.shortcode,
          check: "purchase_itemization",
          mode: "boost",
        },
        { shortcode: linkedProduct.shortcode, check: null, mode: "boost" },
        { shortcode: line.shortcode, check: null, mode: "boost" },
        { shortcode: linkedShipment.shortcode, check: null, mode: "boost" },
      ]),
    );
    // boostedWorkRecordIdsSql includes Purchase + linked children, excludes unrelated records.
    const boostedSqlRows = await getDb(ctx.db).execute<{ shortcode: string }>(
      sql`SELECT shortcode FROM (${boostedWorkRecordIdsSql(memberA.id)}) boosted`,
    );
    const boostedCodes = new Set(boostedSqlRows.rows.map((r) => r.shortcode));
    expect(boostedCodes.has(order.shortcode)).toBe(true);
    expect(boostedCodes.has(linkedProduct.shortcode)).toBe(true);
    expect(boostedCodes.has(linkedShipment.shortcode)).toBe(true);
    expect(boostedCodes.has(unrelatedProduct.shortcode)).toBe(false);
    expect(boostedCodes.has(unrelatedShipment.shortcode)).toBe(false);

    expect(
      (await priorityDecisions(memberA.id)).map(({ slot }) => slot),
    ).toEqual([workOutcomeKey(purchaseOutcome)]);

    // An explicit child boost supplies its own reason. Undo restores inheritance.
    const prior = resolved.get(workOutcomeKey(productOutcome))!;
    const childBoost = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      ...productOutcome,
      intent: "boost",
      reason: "Prioritize the photo for the catalog",
      revision: prior.revision,
    });
    expect(await ledgerModes(memberA.id)).toContainEqual({
      shortcode: linkedProduct.shortcode,
      check: productOutcome.check,
      mode: "boost",
    });
    const childUndo = await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      ...productOutcome,
      intent: "undo",
      reason: "Restore the order priority",
      revision: childBoost.priority!.revision,
    });
    expect(childUndo.priority).toEqual(prior);

    // Dismissal masks inheritance for this child check.
    await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      ...productOutcome,
      intent: "dismiss",
      reason: "Leave the photo",
      revision: prior.revision,
    });
    const siblingProductOutcome = {
      id: linkedProduct.shortcode,
      check: "product_brand",
    };
    const childPriorities = await readWorkPriorities(ctx.db, memberA.id, [
      productOutcome,
      siblingProductOutcome,
    ]);
    expect(childPriorities.has(workOutcomeKey(productOutcome))).toBe(false);
    expect(
      childPriorities.get(workOutcomeKey(siblingProductOutcome))?.mode,
    ).toBe("boost");
    expect(await ledgerModes(memberA.id)).toContainEqual({
      shortcode: linkedProduct.shortcode,
      check: productOutcome.check,
      mode: "dismiss",
    });

    const replacement = await withTransactionDatabase(ctx.db, async (tx) => {
      await closeNeedsYouQuestions(tx, [question.dedupeKey]);
      return upsertNeedsYouQuestion(tx, {
        ...question,
        dedupeKey: question.dedupeKey + "-new",
      });
    });
    expect(await ledgerModes(memberA.id)).toContainEqual({
      shortcode: order.shortcode,
      check: "purchase_itemization",
      mode: "boost",
    });
    await markNeedsYouAnswered(ctx.db, {
      id: replacement!.id,
      actionId: "synthetic-answer",
      userId: ctx.actor.userId,
    });
    expect(await ledgerModes(memberA.id)).toEqual([]);

    // Inherited Product / Shipment boosts vanish immediately.
    expect(
      (
        await readWorkPriorities(ctx.db, memberA.id, [
          purchaseOutcome,
          productOutcome,
          shipmentOutcome,
        ])
      ).size,
    ).toBe(0);

    // Reopening through publication never revives the old parent boost.
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, line.id));
    await publish("purchase", order.id);
    expect(await ledgerModes(memberA.id)).toEqual([]);

    // Non-itemization Purchase boost (e.g. settlement) NEVER bleeds to linked Products or Shipments.
    await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: otherOrder.order.shortcode,
      check: "settlement_reference",
      intent: "boost",
      reason: "Check bank match only",
      revision: null,
    });
    const settlementScope = await readWorkPriorities(ctx.db, memberA.id, [
      { id: otherOrder.order.shortcode, check: "settlement_reference" },
      { id: otherOrder.order.shortcode, check: "purchase_itemization" },
      unrelatedShipmentOutcome,
    ]);
    expect(
      settlementScope.get(
        workOutcomeKey({
          id: otherOrder.order.shortcode,
          check: "settlement_reference",
        }),
      )?.mode,
    ).toBe("boost");
    expect(
      settlementScope.has(
        workOutcomeKey({
          id: otherOrder.order.shortcode,
          check: "purchase_itemization",
        }),
      ),
    ).toBe(false);
    expect(settlementScope.has(workOutcomeKey(unrelatedShipmentOutcome))).toBe(
      false,
    );
  });

  it("releases a verified boost once a repair Run and dismissed question both settle", async () => {
    const { memberA, actorA } = await setupMembers();
    const { order } = await createUnitemizedPurchase(memberA.id);
    const outcome = { id: order.shortcode, check: "purchase_itemization" };
    await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      ...outcome,
      intent: "boost",
      reason: "Review this order",
      revision: null,
    });
    const generation = crypto.randomUUID();
    const activeRun = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: memberA.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Member",
      actorEmail: "member-a@example.test",
      actorLedgerPartyShortcode: memberA.shortcode,
      actorLedgerPartyName: memberA.name,
      actorLedgerPartyKind: memberA.kind,
      trigger: "manual",
      purpose: "purchase_repair",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      dispatchEventId: generation,
      agentSessionId: "synthetic-repair-agent",
      status: "running",
      input: fromPartial({ purchaseId: order.id }),
    });
    await getDb(ctx.db)
      .insert(browserRepairProposal)
      .values({
        purchaseId: order.id,
        ledgerPartyId: memberA.id,
        userId: ctx.actor.userId,
        runId: activeRun.id,
        generation,
        piTaskId: "fixture",
        proposal: fromPartial({}),
        proposalHash: "0".repeat(64),
      });
    const dedupeKey = `repair:${order.id}:fixture`;
    await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey,
        kind: "triage_decision",
        clusterKey: `repair:${order.id}`,
        prompt: "Synthetic review",
        primaryEntity: "purchase",
        primaryEntityId: order.id,
        primaryShortcode: order.shortcode,
        memberPartyId: memberA.id,
        actions: [],
        metadata: { repairAsk: { slot: "order" } },
      });
    await publishQualitySnapshots(ctx.db, {
      kind: "purchase",
      ids: [order.id],
      rows: [
        {
          kind: "purchase",
          entityId: order.id,
          rulesVersion: 1,
          checks: { purchase_itemization: "pass" },
        },
      ],
    });
    expect(await priorityDecisions(memberA.id)).toHaveLength(1);

    await closeNeedsYouQuestions(ctx.db, [dedupeKey]);
    expect(await ledgerModes(memberA.id)).toEqual([
      {
        shortcode: order.shortcode,
        check: "purchase_itemization",
        mode: "boost",
      },
    ]);
    expect(
      await reconcileSettledRun(ctx.db, {
        runId: activeRun.id,
        generation,
        operationId: "fixture-terminal",
      }),
    ).toMatchObject({ status: "completed" });
    expect(await ledgerModes(memberA.id)).toEqual([]);
    expect(
      (await priorityDecisions(memberA.id)).map(({ value }) => value),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "expire" })]),
    );
  });

  it("ranks a moved-up purchase ahead of a newer, higher-value purchase", async () => {
    const { memberA, actorA } = await setupMembers();
    const first = await createUnitemizedPurchase(memberA.id, {
      displayLabel: "Synthetic Older Order",
      date: "2026-10-01",
    });
    const second = await createUnitemizedPurchase(memberA.id, {
      displayLabel: "Synthetic Newer Expensive Order",
      date: "2026-12-30",
    });
    await mutateWorkPriority(ctx.db, actorA, memberA.id, {
      id: first.order.shortcode,
      check: "purchase_itemization",
      intent: "boost",
      reason: "Move up older order",
      revision: null,
    });

    const ranked = await rankPurchaseRepairs(
      ctx.db,
      { ledgerPartyId: memberA.id, userId: ctx.actor.userId },
      [
        {
          shortcode: second.order.shortcode,
          date: "2026-12-30",
          createdMs: Date.parse("2026-12-30T12:00:00.000Z"),
          amount: 500,
        },
        {
          shortcode: first.order.shortcode,
          date: "2026-10-01",
          createdMs: Date.parse("2026-12-30T12:00:00.000Z"),
          amount: 25,
        },
      ],
      "order",
      "recent",
      new Date("2026-12-31T18:00:00.000Z"),
    );

    expect(ranked.map((entry) => entry.row.shortcode)).toEqual([
      first.order.shortcode,
      second.order.shortcode,
    ]);
    expect(ranked[0]?.pick.score).toBeGreaterThan(ranked[1]!.pick.score);
  });
});
