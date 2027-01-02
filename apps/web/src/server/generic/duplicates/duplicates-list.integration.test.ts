import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { purchaseDuplicateType } from "~/domains/purchase/server/repo/duplicates";
import { vendorDuplicateType } from "~/domains/vendor/server/repo/duplicates";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  emailPurchaseLink,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  vendor,
} from "~/server/db/schema";
import { loadDuplicateTypeRegistry } from "~/server/entity-kernel/plugins";
import { hasOpenNeedsYouQuestionSql } from "~/server/generic/data-quality/repo/builders";
import {
  keepSeparateDuplicates,
  mergeDuplicates,
} from "~/server/generic/duplicates/answer";
import { canonicalPairKey } from "~/server/generic/duplicates/core";
import { readLikelyDuplicatesList } from "~/server/generic/duplicates/read";
import {
  createDuplicateTypeRegistry,
  type AnyDuplicateTypeEntry,
} from "~/server/generic/duplicates/registry";
import {
  evaluateDuplicateIds,
  sweepDuplicateTypePage,
  sweepRegisteredDuplicatesPage,
  type DuplicateBudgetHitReport,
  type DuplicateSweepCursorState,
} from "~/server/generic/duplicates/runner";
import {
  LIKELY_DUPLICATES_CLUSTER_KEY,
  likelyDuplicateDedupeKey,
  parseLikelyDuplicateMetadata,
} from "~/server/generic/duplicates/storage";
import { runUndoMerge } from "~/server/generic/merge/operations/merge-undo.server";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

describe("Shared Likely duplicates backend (Postgres integration)", () => {
  const ctx = withTestDb();

  async function createMemberContext() {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
    });
    const actor = ctx.actor;
    return { party, actor };
  }

  async function makeBankAccount() {
    return createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "cash" },
    });
  }

  async function makeBankOnlyPurchase(input: {
    accountId: Awaited<ReturnType<typeof makeBankAccount>>["entityId"];
    vendorId: VendorId;
    date: string;
    amountMinor: bigint;
  }) {
    const pur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: input.vendorId,
      date: input.date,
      orderId: null,
      statedTotal: null,
    });
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: input.accountId,
      kind: "purchase",
      status: "posted",
      postedDate: input.date,
      amount: input.amountMinor,
      merchant: "Synthetic Bank Charge",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: pur.id,
      amountMinor: input.amountMinor,
      confirmsMerchant: true,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: pur.id,
      name: "Synthetic Bank Charge",
      cost: input.amountMinor,
      date: input.date,
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });
    return pur;
  }

  const activeVendorType: AnyDuplicateTypeEntry = {
    ...vendorDuplicateType,
    active: true,
  };

  it("lists a Purchase pair from captured writes and keeps an unrelated open pair", async () => {
    const registry = await loadDuplicateTypeRegistry();
    const account = await makeBankAccount();
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Drain Supplies",
    });
    const earlier = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-05-02",
      orderId: "SYN-EARLIER",
      statedTotal: 1_200n,
    });
    const earlierBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: store.id,
      date: "2026-05-02",
      amountMinor: 1_200n,
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-05-18",
      orderId: "SYN-ARRIVING",
      statedTotal: 2_300n,
    });
    const listedPairs = async () => {
      const list = await readLikelyDuplicatesList(ctx.db, registry);
      return list.groups
        .find((group) => group.entity === "purchase")
        ?.rows.map((row) => row.members.map((member) => member.id).sort());
    };

    const existingPair = [earlier.shortcode, earlierBank.shortcode].sort();
    const drain = () =>
      executeBackgroundJobV4(ctx.db, { version: 4, kind: "derived_drain" });
    await drain();
    expect(await listedPairs()).toEqual([existingPair]);

    const arrivingBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: store.id,
      date: "2026-05-18",
      amountMinor: 2_300n,
    });
    expect(await listedPairs()).toEqual([existingPair]);
    await drain();
    await drain();
    expect(await listedPairs()).toEqual(
      expect.arrayContaining([
        existingPair,
        [order.shortcode, arrivingBank.shortcode].sort(),
      ]),
    );
    expect(await listedPairs()).toHaveLength(2);
  });

  it("enforces lifecycle: idempotent zero-write re-runs, auto-close, reopen when matching again on the same facts, and permanent member separation", async () => {
    const { party, actor } = await createMemberContext();
    const registry = createDuplicateTypeRegistry([activeVendorType]);

    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Harbor Coffee",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Harbor Coffee LLC",
    });
    const pairKey = canonicalPairKey("vendor", storeA.id, storeB.id);
    const dedupeKey = likelyDuplicateDedupeKey(pairKey);

    // 1. First sweep opens the pair as `likely`.
    const first = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(first.opened).toBe(1);
    expect(first.closed).toBe(0);

    const [openedRow] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));
    expect(openedRow).toBeDefined();
    expect(openedRow!.status).toBe("open");
    expect(openedRow!.clusterKey).toBe(LIKELY_DUPLICATES_CLUSTER_KEY);
    expect(openedRow!.kind).toBe("duplicate_or_conflict");
    const openedMeta = parseLikelyDuplicateMetadata(openedRow!.metadata);
    expect(openedMeta?.rank).toBe("likely");
    expect(openedMeta?.evidence.map((item) => item.code)).toEqual([
      "store_same_normalized_name",
    ]);
    expect(openedMeta).not.toHaveProperty("aiNote");
    const firstUpdatedAt = openedRow!.updatedAt.getTime();

    // 2. Re-running with nothing changed writes nothing (`updatedAt` untouched).
    const second = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(second.opened).toBe(0);
    expect(second.reopened).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.closed).toBe(0);
    expect(second.unchanged).toBe(1);

    const [afterNoop] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, openedRow!.id));
    expect(afterNoop!.updatedAt.getTime()).toBe(firstUpdatedAt);

    // 3. When the pair disappears, it auto-closes (distinguishable from a member answer).
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Unrelated Bakery" })
      .where(eq(vendor.id, storeB.id));
    const third = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(third.closed).toBe(1);

    const [autoClosed] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, openedRow!.id));
    expect(autoClosed!.status).toBe("dismissed");
    expect(autoClosed!.answeredByUserId).toBeNull();
    expect(autoClosed!.answeredAt).toBeNull();

    // 4. Matching again on the exact same facts reopens the auto-closed row.
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "The Synthetic Harbor Coffee LLC" })
      .where(eq(vendor.id, storeB.id));
    const fourth = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(fourth.reopened).toBe(1);
    expect(fourth.opened).toBe(0);

    const [reopened] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, openedRow!.id));
    expect(reopened!.status).toBe("open");
    expect(parseLikelyDuplicateMetadata(reopened!.metadata)?.digest).toBe(
      openedMeta?.digest,
    );

    // 5. Member keeps separate -> status `answered` + `Decision(identity, distinct)`; never returns.
    const answerResult = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      { questionIds: [reopened!.id] },
    );
    expect(answerResult.appliedIds).toEqual([reopened!.id]);
    expect(answerResult.skipped).toEqual([]);

    const [answered] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, reopened!.id));
    expect(answered!.status).toBe("answered");
    expect(answered!.answeredByUserId).toBe(actor.userId);
    expect(answered!.answeredAt).not.toBeNull();

    const distinctDecisions = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(
        and(eq(decision.channel, "identity"), eq(decision.kind, "distinct")),
      );
    expect(distinctDecisions.length).toBe(1);

    // Changing store name again still never reopens a member-separated pair.
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Harbor Coffee Inc." })
      .where(eq(vendor.id, storeB.id));
    const fifth = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(fifth.opened).toBe(0);
    expect(fifth.reopened).toBe(0);
    const [permanentlyAnswered] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, reopened!.id));
    expect(permanentlyAnswered!.status).toBe("answered");
  });

  it("enforces an open-row cap across multiple sweeps, logs once per sweep, and keeps closing stale rows", async () => {
    for (let index = 1; index <= 4; index += 1) {
      await insertFieldsFixture(ctx.db, "vendor", {
        name: `Synthetic Cap Merchant ${index}`,
      });
      await insertFieldsFixture(ctx.db, "vendor", {
        name: `The Synthetic Cap Merchant ${index} Inc.`,
      });
    }

    const cappedVendorType: AnyDuplicateTypeEntry = {
      ...activeVendorType,
      volumeBudget: 2,
    };
    const registry = createDuplicateTypeRegistry([cappedVendorType]);

    async function runFullSweep() {
      const reports: DuplicateBudgetHitReport[] = [];
      let cursor: DuplicateSweepCursorState | null = null;
      let opened = 0;
      let closed = 0;
      let pages = 0;
      do {
        const step = await sweepRegisteredDuplicatesPage(ctx.db, registry, {
          cursor,
          limit: 1,
          onBudgetHit: (report) => reports.push(report),
        });
        pages += 1;
        opened += step.page?.opened ?? 0;
        closed += step.page?.closed ?? 0;
        cursor = step.nextCursor;
      } while (cursor !== null && pages < 25);
      return { pages, opened, closed, reports };
    }

    // Sweep 1 opens at most 2 rows across all pages and warns once (not per page).
    const sweep1 = await runFullSweep();
    expect(sweep1.pages).toBeGreaterThan(2);
    expect(sweep1.opened).toBe(2);
    expect(sweep1.reports).toHaveLength(1);
    expect(sweep1.reports[0]).toMatchObject({
      entity: "vendor",
      volumeBudget: 2,
      openCount: 2,
    });

    // Sweep 2 opens 0 more rows (open-row cap holds across sweeps) and warns once.
    const sweep2 = await runFullSweep();
    expect(sweep2.opened).toBe(0);
    expect(sweep2.closed).toBe(0);
    expect(sweep2.reports).toHaveLength(1);

    const openAfterSweep2 = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          eq(needsYouQuestion.status, "open"),
        ),
      );
    expect(openAfterSweep2).toHaveLength(2);

    // Make one of the 2 open pairs stop matching while the cap is still full.
    const staleOpenRow = openAfterSweep2[0]!;
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Completely Unrelated Name" })
      .where(
        eq(vendor.id, parseEntityId("vendor", staleOpenRow.secondaryEntityId!)),
      );

    // Sweep 3 still closes the stale row and fills only the 1 freed slot, staying at 2 open.
    const sweep3 = await runFullSweep();
    expect(sweep3.closed).toBe(1);
    expect(sweep3.opened).toBe(1);

    const [closedStale] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, staleOpenRow.id));
    expect(closedStale!.status).toBe("dismissed");

    const openAfterSweep3 = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          eq(needsYouQuestion.status, "open"),
        ),
      );
    expect(openAfterSweep3).toHaveLength(2);
  });

  it("excludes possible rows from every Work/needs-you count and read while exposing them separately in duplicates.list", async () => {
    const { party, actor } = await createMemberContext();
    const registry = createDuplicateTypeRegistry([activeVendorType]);

    // 1. `likely` Store pair (same normalized name).
    const likelyA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Maple Supply",
    });
    const likelyB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Maple Supply Co.",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: likelyA.id,
      date: "2026-02-01",
      statedTotal: 1_200n,
    });

    // 2. `possible` Store pair (`store_name_extends` with live Purchases on both).
    const possibleA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic River Hardware",
    });
    const possibleB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic River Hardware Outlet",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: possibleA.id,
      date: "2026-02-02",
      statedTotal: 1_800n,
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: possibleB.id,
      date: "2026-02-03",
      statedTotal: 2_100n,
    });

    const swept = await sweepDuplicateTypePage(ctx.db, vendorDuplicateType, {
      allowInactive: true,
    });
    expect(swept.opened).toBe(2);

    // Every NeedsYou / Work count and read MUST exclude `possible`.
    const counts = await countOpenNeedsYouQuestions(
      ctx.db,
      party.id,
      null,
      true,
    );
    expect(counts.totalCount).toBe(1);
    expect(counts.missingFactCount).toBe(1);
    expect(counts.alertCount).toBe(0);

    const needsYou = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: party.id,
      directMember: true,
    });
    expect(needsYou.totalCount).toBe(1);
    expect(needsYou.items.length).toBe(1);
    expect(needsYou.groups.length).toBe(1);
    expect(needsYou.groups[0]!.count).toBe(1);

    // Data-quality `hasOpenNeedsYouQuestionSql` also excludes `possible`.
    const dqFlags = await getDb(ctx.db).execute<{
      id: string;
      has_open: boolean;
    }>(sql`
      SELECT v.id::text AS id, ${hasOpenNeedsYouQuestionSql("vendor", sql`v.id`)} AS has_open
      FROM "Vendor" v
      WHERE v.id IN (${likelyA.id}::uuid, ${possibleA.id}::uuid)
    `);
    const flagById = new Map(dqFlags.rows.map((r) => [r.id, r.has_open]));
    expect(flagById.get(likelyA.id)).toBe(true);
    expect(flagById.get(possibleA.id)).toBe(false);

    // `duplicates.list` returns `likely` in `rows` and `possible` in `possibleRows`.
    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listed.totalCount).toBe(1);
    expect(listed.possibleCount).toBe(1);
    expect(listed.groups).toHaveLength(1);
    const storeGroup = listed.groups[0]!;
    expect(storeGroup.entity).toBe("vendor");
    expect(storeGroup.label).toBe("Stores");
    expect(storeGroup.count).toBe(1);
    expect(storeGroup.isMergeAvailable).toBe(true);
    expect(storeGroup.rows).toHaveLength(1);
    expect(storeGroup.possibleRows).toHaveLength(1);
    expect(storeGroup.rows[0]!.rank).toBe("likely");
    expect(storeGroup.rows[0]!.isMergeAvailable).toBe(true);
    expect(storeGroup.rows[0]!.defaultKeepId).toBe(likelyA.shortcode);
    expect(storeGroup.rows[0]).not.toHaveProperty("aiNote");
    expect(storeGroup.rows[0]!.evidence[0]!.text).toBe(
      "Same name, ignoring punctuation and endings like LLC",
    );
    expect(storeGroup.rows[0]!.members.map((m) => m.id).sort()).toEqual(
      [likelyA.shortcode, likelyB.shortcode].sort(),
    );
    const likelyMemberWithPurchase = storeGroup.rows[0]!.members.find(
      (m) => m.id === likelyA.shortcode,
    )!;
    expect(likelyMemberWithPurchase.facts).toEqual([
      { key: "purchaseCount", label: "Purchases", value: "1 purchase" },
    ]);

    // Member can keep a `possible` row separate via `keepSeparateDuplicates`.
    const possibleRow = storeGroup.possibleRows[0]!;
    const kept = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        questionIds: [possibleRow.id],
      },
    );
    expect(kept.appliedIds).toEqual([possibleRow.id]);
    expect(kept.skipped).toEqual([]);
  });

  it("bulk keepSeparate applies rows sharing a record, detects once per type under lock, and skips stale or missing rows", async () => {
    const { party, actor } = await createMemberContext();
    const detectSpy = vi.spyOn(activeVendorType.detector, "detect");
    const registry = createDuplicateTypeRegistry([activeVendorType]);

    // 3 stores with identical normalized name -> pairs (A,B), (A,C), (B,C) all share records.
    const sA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trio Roasters",
    });
    const sB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Trio Roasters LLC",
    });
    const sC = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trio Roasters Inc.",
    });

    // Separate pair that will go stale before answering.
    const staleA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Stale Studio",
    });
    const staleB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Stale Studio Co.",
    });

    await sweepDuplicateTypePage(ctx.db, activeVendorType);
    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    const rows = listed.groups[0]!.rows;
    const findRow = (sc1: string, sc2: string) =>
      rows.find((row) => {
        const ids = new Set(row.members.map((m) => m.id));
        return ids.has(sc1) && ids.has(sc2);
      })!;

    const pairAB = findRow(sA.shortcode, sB.shortcode);
    const pairAC = findRow(sA.shortcode, sC.shortcode);
    const stalePair = findRow(staleA.shortcode, staleB.shortcode);

    // Mutate `staleB` after the list was read so live evidence no longer matches.
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Completely Different Shop" })
      .where(eq(vendor.id, staleB.id));

    detectSpy.mockClear();
    const missingId = "00000000-0000-4000-8000-000000000099";
    const result = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        questionIds: [pairAB.id, pairAC.id, stalePair.id, missingId],
      },
    );

    // Live evidence is read ONCE for the vendor type across all requested rows.
    expect(detectSpy).toHaveBeenCalledTimes(1);
    detectSpy.mockRestore();

    // Both (A, B) and (A, C) share record A and both apply cleanly.
    expect(result.appliedIds).toEqual([pairAB.id, pairAC.id]);
    expect(result.skipped).toEqual([
      expect.objectContaining({
        questionId: stalePair.id,
        reason: "stale_evidence",
      }),
      expect.objectContaining({
        questionId: missingId,
        reason: "not_found",
      }),
    ]);

    const dbRows = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id, status: needsYouQuestion.status })
      .from(needsYouQuestion);
    const statusById = new Map(dbRows.map((row) => [row.id, row.status]));
    expect(statusById.get(pairAB.id)).toBe("answered");
    expect(statusById.get(pairAC.id)).toBe("answered");
    expect(statusById.get(stalePair.id)).toBe("open");
  });

  it("handles group rows, Purchase display facts, upstream cause nesting, inactive type gating, and evaluateDuplicateIds", async () => {
    const { party, actor } = await createMemberContext();
    const account = await makeBankAccount();

    // 1. Production registry lists all four types with merge hooks enabled.
    const prodRegistry = await loadDuplicateTypeRegistry();
    expect(prodRegistry.get("vendor")?.active).toBe(true);
    expect(prodRegistry.get("vendor")?.isMergeAvailable).toBe(true);
    expect(prodRegistry.get("vendor")?.merge).toBeDefined();
    expect(prodRegistry.get("vendor")?.volumeBudget).toBe(200);
    expect(prodRegistry.get("financialTransaction")?.active).toBe(true);
    expect(prodRegistry.get("financialTransaction")?.isMergeAvailable).toBe(
      true,
    );
    expect(prodRegistry.get("financialTransaction")?.merge).toBeDefined();
    expect(prodRegistry.get("financialTransaction")?.volumeBudget).toBe(200);
    expect(prodRegistry.get("product")?.active).toBe(true);
    expect(prodRegistry.get("product")?.isMergeAvailable).toBe(true);
    expect(prodRegistry.get("product")?.merge).toBeDefined();
    expect(prodRegistry.get("product")?.volumeBudget).toBe(200);
    expect(prodRegistry.get("purchase")?.active).toBe(true);
    expect(prodRegistry.get("purchase")?.isMergeAvailable).toBe(true);
    expect(prodRegistry.get("purchase")?.merge).toBeDefined();
    expect(prodRegistry.get("purchase")?.volumeBudget).toBe(200);

    // Seed a split-charge Purchase group (1 unpaid order target + 2 same-store bank donors).
    const splitStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Hardware",
    });
    const splitTarget = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: splitStore.id,
      date: "2026-05-10",
      orderId: "SYN-SPLIT-1",
      statedTotal: 5_000n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: splitTarget.id,
      name: "Synthetic Brass Lamp",
      cost: 5_000n,
      date: "2026-05-10",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const donorA = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: splitStore.id,
      date: "2026-05-11",
      amountMinor: 2_000n,
    });
    const donorB = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: splitStore.id,
      date: "2026-05-12",
      amountMinor: 3_000n,
    });

    // Seed a cross-store Purchase pair whose two Stores are themselves a duplicate Store pair.
    const crossStoreA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic North Bakery",
    });
    const crossStoreB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic North Bakery LLC",
    });
    const crossOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: crossStoreA.id,
      date: "2026-05-15",
      orderId: "SYN-CROSS-1",
      statedTotal: 3_250n,
    });
    const crossBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: crossStoreB.id,
      date: "2026-05-15",
      amountMinor: 3_250n,
    });

    // A sweep runs active types while keeping an inactive type silent.
    const inactivePurchaseRegistry = createDuplicateTypeRegistry([
      activeVendorType,
      { ...purchaseDuplicateType, active: false },
      prodRegistry.get("financialTransaction")!,
    ]);
    const prodSweep = await sweepRegisteredDuplicatesPage(
      ctx.db,
      inactivePurchaseRegistry,
    );
    expect(prodSweep.page?.entity).toBe("vendor");
    expect(prodSweep.page?.opened).toBe(1);
    expect(prodSweep.nextCursor).toEqual({
      entity: "financialTransaction",
      afterId: null,
      budgetWarned: false,
    });
    const prodSweepBank = await sweepRegisteredDuplicatesPage(
      ctx.db,
      inactivePurchaseRegistry,
      { cursor: prodSweep.nextCursor },
    );
    expect(prodSweepBank.page?.entity).toBe("financialTransaction");
    expect(prodSweepBank.nextCursor).toBeNull();

    const silentEval = await evaluateDuplicateIds(
      ctx.db,
      inactivePurchaseRegistry,
      "purchase",
      [splitTarget.id],
    );
    expect(silentEval.skippedInactive).toBe(true);
    expect(silentEval.opened).toBe(0);

    // 2. With both types active in a test registry, evaluateIds + sweep open Purchase rows alongside Stores.
    const activePurchaseType: AnyDuplicateTypeEntry = {
      ...purchaseDuplicateType,
      active: true,
    };
    const bothRegistry = createDuplicateTypeRegistry([
      activeVendorType,
      activePurchaseType,
    ]);

    const evalRes = await evaluateDuplicateIds(
      ctx.db,
      bothRegistry,
      "purchase",
      [splitTarget.id, crossOrder.id],
    );
    expect(evalRes.opened).toBe(2);

    const fullList = await readLikelyDuplicatesList(ctx.db, bothRegistry);
    const storeGroup = fullList.groups.find((g) => g.entity === "vendor")!;
    const purchaseGroup = fullList.groups.find((g) => g.entity === "purchase")!;
    expect(purchaseGroup.label).toBe("Purchases");
    expect(purchaseGroup.count).toBe(2);
    expect(purchaseGroup.isMergeAvailable).toBe(true);

    // Verify group row shape, prompt wording, and Purchase display facts.
    const groupRow = purchaseGroup.rows.find((row) => row.kind === "group")!;
    expect(groupRow).toBeDefined();
    expect(groupRow.rank).toBe("likely");
    expect(groupRow.members).toHaveLength(3);
    const targetMember = groupRow.members.find((m) => m.role === "target")!;
    const donorMembers = groupRow.members.filter((m) => m.role === "donor");
    expect(targetMember.id).toBe(splitTarget.shortcode);
    expect(donorMembers.map((m) => m.id).sort()).toEqual(
      [donorA.shortcode, donorB.shortcode].sort(),
    );
    expect(targetMember.facts).toEqual([
      { key: "date", label: "Date", value: "May 10, 2026" },
      { key: "total", label: "Total", value: "$50" },
      { key: "paymentStatus", label: "Payment", value: "Unpaid" },
      { key: "items", label: "Items", value: "Synthetic Brass Lamp" },
    ]);
    expect(
      donorMembers[0]!.facts.find((f) => f.key === "paymentStatus")?.value,
    ).toBe("Paid");

    // Verify stored group row uses null secondary + clean prompt wording.
    const [storedGroup] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, groupRow.id));
    expect(storedGroup!.secondaryEntityId).toBeNull();
    expect(storedGroup!.primaryEntityId).toBe(splitTarget.id);
    expect(storedGroup!.prompt).toBe(
      "Are these 3 Synthetic Split Hardware purchases the same?",
    );

    // Verify cross-store Purchase pair carries `cause` pointing to the open Store duplicate row.
    const crossRow = purchaseGroup.rows.find((row) => row.kind === "pair")!;
    const storeRow = storeGroup.rows[0]!;
    expect(crossRow.members.map((m) => m.id).sort()).toEqual(
      [crossOrder.shortcode, crossBank.shortcode].sort(),
    );
    expect(crossRow.cause).not.toBeNull();
    expect(crossRow.cause!.entity).toBe("vendor");
    expect(crossRow.cause!.questionId).toBe(storeRow.id);
    expect(crossRow.cause!.memberRefs.map((r) => r.id).sort()).toEqual(
      [crossStoreA.shortcode, crossStoreB.shortcode].sort(),
    );

    // Keeping the group row separate records distinct decisions for target vs each donor and prevents return.
    const keptGroup = await keepSeparateDuplicates(
      ctx.db,
      bothRegistry,
      actor,
      party.id,
      { questionIds: [groupRow.id] },
    );
    expect(keptGroup.appliedIds).toEqual([groupRow.id]);
    expect(keptGroup.skipped).toEqual([]);

    const reevalAfterDistinct = await evaluateDuplicateIds(
      ctx.db,
      bothRegistry,
      "purchase",
      [splitTarget.id],
    );
    expect(reevalAfterDistinct.opened).toBe(0);
    expect(reevalAfterDistinct.reopened).toBe(0);
  });

  it("merges Store rows per-transaction, enforces stale/marked-distinct/bulk-possible/unsupported rules, isolates batch failures, and undo restores both without returning to the list", async () => {
    const { party, actor } = await createMemberContext();
    const unsupportedPurchaseType: AnyDuplicateTypeEntry = {
      ...purchaseDuplicateType,
      active: true,
      isMergeAvailable: false,
      merge: undefined,
    };
    const registry = createDuplicateTypeRegistry([
      activeVendorType,
      unsupportedPurchaseType,
    ]);

    // 1. Pair 1: `likely` Store pair for merge + undo round-trip.
    const storeKeep = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar Roasters",
    });
    const storeDonor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Cedar Roasters LLC",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeDonor.id,
      date: "2026-06-01",
      statedTotal: 1_500n,
    });

    // 2. Pair 2: `likely` Store pair that will go stale before merge.
    const staleA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Drift Paper",
    });
    const staleB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Drift Paper Inc.",
    });

    // 3. Pair 3: `likely` Store pair that gets marked distinct while open.
    const distinctA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Birch Supply",
    });
    const distinctB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Birch Supply Co.",
    });

    // 4. Pair 4: `likely` Store pair that fails mid-merge (shared orderId collision without orderChoices).
    const collideA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Pine Hardware",
    });
    const collideB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Pine Hardware LLC",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: collideA.id,
      date: "2026-06-02",
      orderId: "SYN-ORD-DUP-1",
      statedTotal: 2_000n,
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: collideB.id,
      date: "2026-06-02",
      orderId: "SYN-ORD-DUP-1",
      statedTotal: 2_000n,
    });

    // 5. Pair 5: `likely` Store pair in the same batch as the failing pair (must still commit).
    const batchGoodA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Willow Books",
    });
    const batchGoodB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Willow Books Inc.",
    });

    // 6. Pair 6: `possible` (weak) Store pair (`store_name_extends` with live Purchases).
    const weakA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alder Goods",
    });
    const weakB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alder Goods Outlet",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: weakA.id,
      date: "2026-06-03",
      statedTotal: 900n,
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: weakB.id,
      date: "2026-06-04",
      statedTotal: 1_100n,
    });

    // 7. Unsupported type: Purchase duplicate pair (no merge hook).
    const account = await makeBankAccount();
    const purStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Unsupported Market",
    });
    const purA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: purStore.id,
      date: "2026-06-05",
      orderId: "SYN-PUR-UNSUP-1",
      statedTotal: 2_500n,
    });
    const purB = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: purStore.id,
      date: "2026-06-05",
      amountMinor: 2_500n,
    });

    await sweepDuplicateTypePage(ctx.db, activeVendorType);
    await evaluateDuplicateIds(ctx.db, registry, "purchase", [
      purA.id,
      purB.id,
    ]);

    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    const storeGroup = listed.groups.find((g) => g.entity === "vendor")!;
    const purchaseGroup = listed.groups.find((g) => g.entity === "purchase")!;

    const findRow = (
      rows: typeof storeGroup.rows,
      codeA: string,
      codeB: string,
    ) =>
      rows.find((row) => {
        const ids = new Set(row.members.map((m) => m.id));
        return ids.has(codeA) && ids.has(codeB);
      })!;

    const rowMain = findRow(
      storeGroup.rows,
      storeKeep.shortcode,
      storeDonor.shortcode,
    );
    const rowStale = findRow(
      storeGroup.rows,
      staleA.shortcode,
      staleB.shortcode,
    );
    const rowDistinct = findRow(
      storeGroup.rows,
      distinctA.shortcode,
      distinctB.shortcode,
    );
    const rowCollide = findRow(
      storeGroup.rows,
      collideA.shortcode,
      collideB.shortcode,
    );
    const rowBatchGood = findRow(
      storeGroup.rows,
      batchGoodA.shortcode,
      batchGoodB.shortcode,
    );
    const rowWeak = findRow(
      storeGroup.possibleRows,
      weakA.shortcode,
      weakB.shortcode,
    );
    const rowPurchase = findRow(
      purchaseGroup.rows,
      purA.shortcode,
      purB.shortcode,
    );

    // Mutate staleB so pair 2 no longer matches.
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Unrelated Florist" })
      .where(eq(vendor.id, staleB.id));

    // Mark pair 3 distinct via Decision while its question row stays open.
    const [distinctSubject, distinctSlot] = [
      `vendor:${distinctA.id}`,
      `vendor:${distinctB.id}`,
    ].sort();
    await getDb(ctx.db).insert(decision).values({
      channel: "identity",
      subject: distinctSubject!,
      slot: distinctSlot!,
      other: distinctSlot!,
      field: null,
      kind: "distinct",
      value: null,
      actorKind: "member",
      actorId: actor.userId,
    });

    // A) Batch with: 1 good row + 1 failing mid-merge row + 1 stale row + 1 marked-distinct row + 1 weak row + 1 unsupported type.
    const batchResult = await mergeDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        rows: [
          { questionId: rowBatchGood.id, keepId: batchGoodB.shortcode },
          { questionId: rowCollide.id, keepId: collideA.shortcode },
          { questionId: rowStale.id, keepId: staleA.shortcode },
          { questionId: rowDistinct.id, keepId: distinctA.shortcode },
          { questionId: rowWeak.id, keepId: weakA.shortcode },
          { questionId: rowPurchase.id, keepId: purA.shortcode },
        ],
      },
    );

    expect(batchResult.merged).toHaveLength(1);
    expect(batchResult.merged[0]).toMatchObject({
      questionId: rowBatchGood.id,
      survivor: {
        entity: "vendor",
        id: batchGoodB.shortcode,
        label: "The Synthetic Willow Books Inc.",
      },
    });
    expect(batchResult.skipped).toEqual([
      expect.objectContaining({
        questionId: rowCollide.id,
        reason: "merge_failed",
      }),
      expect.objectContaining({
        questionId: rowStale.id,
        reason: "stale_evidence",
      }),
      expect.objectContaining({
        questionId: rowDistinct.id,
        reason: "marked_distinct",
      }),
      expect.objectContaining({
        questionId: rowWeak.id,
        reason: "bulk_possible_refused",
      }),
      expect.objectContaining({
        questionId: rowPurchase.id,
        reason: "unsupported",
      }),
    ]);

    // Verify failing row rolled back cleanly (both collide vendors remain live and question stays open).
    const collideVendors = await getDb(ctx.db)
      .select({ id: vendor.id, deletedAt: vendor.deletedAt })
      .from(vendor)
      .where(sql`${vendor.id} IN (${collideA.id}::uuid, ${collideB.id}::uuid)`);
    expect(collideVendors.every((row) => row.deletedAt === null)).toBe(true);

    // B) Weak (`possible`) row accepted on its own (single-row call).
    const singleWeakResult = await mergeDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        rows: [{ questionId: rowWeak.id, keepId: weakA.shortcode }],
      },
    );
    expect(singleWeakResult.skipped).toEqual([]);
    expect(singleWeakResult.merged).toHaveLength(1);
    expect(singleWeakResult.merged[0]!.survivor.id).toBe(weakA.shortcode);

    // C) Single merge of pair 1 keeping `storeKeep` (even though `storeDonor` had the purchase -> tests explicit keeper choice),
    //    then undo restores both Stores and the pair does NOT come back to the list.
    expect(rowMain.defaultKeepId).toBe(storeDonor.shortcode);
    const mergeMain = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: rowMain.id, keepId: storeKeep.shortcode }],
    });
    expect(mergeMain.skipped).toEqual([]);
    expect(mergeMain.merged).toHaveLength(1);
    const mergedMain = mergeMain.merged[0]!;
    expect(mergedMain.survivor).toEqual({
      entity: "vendor",
      id: storeKeep.shortcode,
      label: "Synthetic Cedar Roasters",
    });

    // Donor is soft-deleted; question is answered.
    const [donorAfterMerge] = await getDb(ctx.db)
      .select({ deletedAt: vendor.deletedAt })
      .from(vendor)
      .where(eq(vendor.id, storeDonor.id));
    expect(donorAfterMerge!.deletedAt).not.toBeNull();

    const [questionAfterMerge] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, rowMain.id));
    expect(questionAfterMerge!.status).toBe("answered");

    // Undo the merge via generic `runUndoMerge`.
    const undoRes = await runUndoMerge(
      ctx.db,
      {
        entity: "vendor",
        id: mergedMain.survivor.id,
        receiptId: mergedMain.receiptId,
      },
      actor,
    );
    expect(undoRes.status).toBe("undone");

    // Both Stores are live again.
    const bothAfterUndo = await getDb(ctx.db)
      .select({ id: vendor.id, deletedAt: vendor.deletedAt })
      .from(vendor)
      .where(
        sql`${vendor.id} IN (${storeKeep.id}::uuid, ${storeDonor.id}::uuid)`,
      );
    expect(bothAfterUndo).toHaveLength(2);
    expect(bothAfterUndo.every((row) => row.deletedAt === null)).toBe(true);

    // Re-sweeping and reading the list must NOT bring the undone pair back.
    await sweepDuplicateTypePage(ctx.db, activeVendorType);
    const listedAfterUndo = await readLikelyDuplicatesList(ctx.db, registry);
    const vendorRowsAfterUndo =
      listedAfterUndo.groups
        .find((g) => g.entity === "vendor")
        ?.rows.concat(
          listedAfterUndo.groups.find((g) => g.entity === "vendor")
            ?.possibleRows ?? [],
        ) ?? [];
    expect(
      vendorRowsAfterUndo.some((row) => {
        const ids = new Set(row.members.map((m) => m.id));
        return ids.has(storeKeep.shortcode) && ids.has(storeDonor.shortcode);
      }),
    ).toBe(false);
  });

  it("keeps earlier merges when a later row fails unexpectedly, and rolls back a merge whose row can't be answered", async () => {
    const { party, actor } = await createMemberContext();
    const pairs = await Promise.all(
      [
        "Synthetic Aspen Tea",
        "Synthetic Rowan Tools",
        "Synthetic Hazel Yarn",
      ].map(async (name) => ({
        keep: await insertFieldsFixture(ctx.db, "vendor", { name }),
        donor: await insertFieldsFixture(ctx.db, "vendor", {
          name: `${name} LLC`,
        }),
      })),
    );
    const [good, broken, unanswerable] = pairs;
    const registry = createDuplicateTypeRegistry([
      {
        ...activeVendorType,
        merge: async (db, input) => {
          const result = await activeVendorType.merge!(db, input);
          if (input.targetId === broken!.keep.id)
            throw new Error("Synthetic failure after writing");
          if (input.targetId === unanswerable!.keep.id)
            await getDb(db)
              .update(needsYouQuestion)
              .set({ status: "dismissed" })
              .where(eq(needsYouQuestion.status, "open"));
          return result;
        },
      },
    ]);
    await sweepDuplicateTypePage(ctx.db, activeVendorType);
    const { groups } = await readLikelyDuplicatesList(ctx.db, registry);
    const rows = pairs.map(({ keep }) => ({
      questionId: groups[0]!.rows.find((row) =>
        row.members.some((member) => member.id === keep.shortcode),
      )!.id,
      keepId: keep.shortcode,
    }));

    const result = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows,
    });
    expect(result.merged.map((row) => row.questionId)).toEqual([
      rows[0]!.questionId,
    ]);
    expect(result.skipped).toEqual([
      expect.objectContaining({
        questionId: rows[1]!.questionId,
        reason: "merge_failed",
      }),
      expect.objectContaining({
        questionId: rows[2]!.questionId,
        reason: "not_found",
      }),
    ]);
    const live = await getDb(ctx.db)
      .select({ id: vendor.id })
      .from(vendor)
      .where(sql`${vendor.deletedAt} IS NULL`);
    const liveIds = new Set(live.map((row) => row.id));
    expect(liveIds.has(good!.donor.id)).toBe(false);
    for (const { donor } of [broken!, unanswerable!])
      expect(liveIds.has(donor.id)).toBe(true);
    const open = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.status, "open"));
    expect(open.map((row) => row.id)).toEqual(
      expect.arrayContaining([rows[1]!.questionId, rows[2]!.questionId]),
    );
  });

  it("merges Purchase duplicate rows without inflating spend, enforces keeper/conservation/batch rules, and supports undo without relisting", async () => {
    const { party, actor } = await createMemberContext();
    const cardAccount = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Visa",
      identity: { kind: "credit_card", network: "visa" },
    });
    const registry = await loadDuplicateTypeRegistry();

    const makeVerifiedCardPlaceholder = async (input: {
      vendorId: VendorId;
      date: string;
      amountMinor: bigint;
    }) => {
      const pur = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: input.vendorId,
        date: input.date,
        orderId: null,
        statedTotal: input.amountMinor,
      });
      const tx = await insert(ctx.db, "financialTransaction", {
        accountId: cardAccount.entityId,
        kind: "purchase",
        status: "posted",
        postedDate: input.date,
        transactionDate: input.date,
        amount: input.amountMinor,
        merchant: "Synthetic Card Charge",
      });
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        transactionId: tx.id,
        purchaseId: pur.id,
        amountMinor: input.amountMinor,
        confirmsMerchant: true,
      });
      await insertFieldsFixture(ctx.db, "expense", {
        purchaseId: pur.id,
        name: "Synthetic Card Charge",
        cost: input.amountMinor,
        date: input.date,
        costType: "services",
        lineBasis: "allocation",
        lineKind: "principal",
        economicRole: "vendor",
        bookingTransactionCode: tx.shortcode,
      });
      return pur;
    };

    const assertPlainRefusal = (detail: string) => {
      expect(detail.length).toBeGreaterThan(0);
      expect(detail).not.toMatch(/\b(?:PUR|FTX|EXP|VEN|SHP)-[A-Z0-9]{4,}\b/u);
      expect(detail).not.toMatch(
        /\b(?:FinancialTransaction|SourceOrderObservation|lineBasis|allocation|placeholder|Drift|booking)\b/u,
      );
    };

    const readSpendAndAlloc = async (purchaseId: string) => {
      const [expRows, allocRows] = await Promise.all([
        getDb(ctx.db)
          .select({ cost: expense.cost })
          .from(expense)
          .where(
            and(
              eq(expense.purchaseId, parseEntityId("purchase", purchaseId)),
              sql`${expense.deletedAt} IS NULL`,
              eq(expense.economicRole, "vendor"),
              eq(expense.future, false),
            ),
          ),
        getDb(ctx.db)
          .select({
            amountMinor: financialTransactionAllocation.amountMinor,
            confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(
                financialTransactionAllocation.purchaseId,
                parseEntityId("purchase", purchaseId),
              ),
              sql`${financialTransactionAllocation.deletedAt} IS NULL`,
            ),
          ),
      ]);
      return {
        spendMinor: expRows.reduce((acc, row) => acc + (row.cost ?? 0n), 0n),
        allocMinor: allocRows.reduce((acc, row) => acc + row.amountMinor, 0n),
        allocs: allocRows,
      };
    };

    const listPurchaseRows = async () => {
      const listed = await readLikelyDuplicatesList(ctx.db, registry, {
        entity: "purchase",
      });
      const group = listed.groups.find((g) => g.entity === "purchase");
      return [...(group?.rows ?? []), ...(group?.possibleRows ?? [])];
    };

    const findPurchaseRow = (
      rows: Awaited<ReturnType<typeof listPurchaseRows>>,
      codes: readonly string[],
    ) =>
      rows.find((row) => {
        const ids = new Set(row.members.map((m) => m.id));
        return (
          ids.size === codes.length && codes.every((code) => ids.has(code))
        );
      });

    // 1. Single same-store placeholder + unpaid order (seed bank placeholder FIRST
    //    so older createdAt does NOT make it the default keeper).
    const sameStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Same-Store Roasters",
    });
    const sameBank = await makeVerifiedCardPlaceholder({
      vendorId: sameStore.id,
      date: "2026-06-01",
      amountMinor: 4_500n,
    });
    const sameOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: sameStore.id,
      date: "2026-06-01",
      orderId: "SYN-DUP-SAME-1",
      statedTotal: 4_500n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: sameOrder.id,
      name: "Synthetic Espresso Beans",
      cost: 4_500n,
      date: "2026-06-01",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    // 2. $100 order + $40 + $60 same-store placeholders group.
    const splitStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Supply",
    });
    const splitOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: splitStore.id,
      date: "2026-06-05",
      orderId: "SYN-DUP-SPLIT-100",
      statedTotal: 10_000n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: splitOrder.id,
      name: "Synthetic Workbench Top",
      cost: 10_000n,
      date: "2026-06-05",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const split40 = await makeVerifiedCardPlaceholder({
      vendorId: splitStore.id,
      date: "2026-06-06",
      amountMinor: 4_000n,
    });
    const split60 = await makeVerifiedCardPlaceholder({
      vendorId: splitStore.id,
      date: "2026-06-07",
      amountMinor: 6_000n,
    });

    // 3. Cross-store pair one day apart: seller keeps items, marketplace bank charge moves over.
    const sellerStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Ceramic Studio",
    });
    const marketplaceStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Marketplace Pay",
    });
    const crossBank = await makeVerifiedCardPlaceholder({
      vendorId: marketplaceStore.id,
      date: "2026-06-11",
      amountMinor: 7_500n,
    });
    const crossOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: sellerStore.id,
      date: "2026-06-10",
      orderId: "SYN-DUP-CROSS-75",
      statedTotal: 7_500n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: crossOrder.id,
      name: "Synthetic Stoneware Bowl",
      cost: 7_500n,
      date: "2026-06-10",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    // 4. Two itemized same-store orders with different totals (linked by mail referencing diffOrderA's order number).
    const diffStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Tool Works",
    });
    const diffOrderA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: diffStore.id,
      date: "2026-06-15",
      orderId: "SYN-DIFF-TOTAL-1",
      statedTotal: 4_000n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: diffOrderA.id,
      name: "Synthetic Mallet",
      cost: 4_000n,
      date: "2026-06-15",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const diffOrderB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: diffStore.id,
      date: "2026-06-15",
      orderId: null,
      statedTotal: 5_500n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: diffOrderB.id,
      name: "Synthetic Chisel Set",
      cost: 5_500n,
      date: "2026-06-15",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const diffEmail = await insertFieldsFixture(ctx.db, "email", {
      mailboxId: "synthetic-mailbox",
      messageId: "msg-syn-diff-total-1@synthetic.example",
      checksum: "c".repeat(64),
      status: "completed",
      subject: "Synthetic Tool Works order SYN-DIFF-TOTAL-1",
      sender: "orders@synthetic-tools.example",
      receivedAt: new Date("2026-06-15T12:00:00Z"),
      ledgerPartyId: party.id,
      orderKeys: ["SYN-DIFF-TOTAL-1"],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: diffEmail.id,
      purchaseId: diffOrderB.id,
      kind: "accepted",
    });

    // 5. Extra pair for batch test (one good + one failing in one batch).
    const batchStore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Batch Bookstore",
    });
    const batchOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: batchStore.id,
      date: "2026-06-20",
      orderId: "SYN-DUP-BATCH-1",
      statedTotal: 2_800n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: batchOrder.id,
      name: "Synthetic Field Guide",
      cost: 2_800n,
      date: "2026-06-20",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const batchBank = await makeVerifiedCardPlaceholder({
      vendorId: batchStore.id,
      date: "2026-06-20",
      amountMinor: 2_800n,
    });

    await sweepDuplicateTypePage(ctx.db, registry.get("purchase")!);
    const rows = await listPurchaseRows();

    const rowSame = findPurchaseRow(rows, [
      sameOrder.shortcode,
      sameBank.shortcode,
    ])!;
    const rowSplit = findPurchaseRow(rows, [
      splitOrder.shortcode,
      split40.shortcode,
      split60.shortcode,
    ])!;
    const rowCross = findPurchaseRow(rows, [
      crossOrder.shortcode,
      crossBank.shortcode,
    ])!;
    const rowDiff = findPurchaseRow(rows, [
      diffOrderA.shortcode,
      diffOrderB.shortcode,
    ])!;
    const rowBatchGood = findPurchaseRow(rows, [
      batchOrder.shortcode,
      batchBank.shortcode,
    ])!;

    expect(rowSame).toBeDefined();
    expect(rowSplit).toBeDefined();
    expect(rowCross).toBeDefined();
    expect(rowDiff).toBeDefined();
    expect(rowBatchGood).toBeDefined();

    // Default keeper is always the order/itemized side, never the bank-only placeholder.
    expect(rowSame.defaultKeepId).toBe(sameOrder.shortcode);
    expect(rowSplit.defaultKeepId).toBe(splitOrder.shortcode);
    expect(rowCross.defaultKeepId).toBe(crossOrder.shortcode);

    // E) Bank-only keeper explicitly chosen -> refused with exact plain message and no change.
    const bankKeeperRefused = await mergeDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      { rows: [{ questionId: rowSame.id, keepId: sameBank.shortcode }] },
    );
    expect(bankKeeperRefused.merged).toEqual([]);
    expect(bankKeeperRefused.skipped).toEqual([
      {
        questionId: rowSame.id,
        reason: "merge_failed",
        detail:
          "Keep the order, not the bank charge. Its items and store stay on the merged purchase.",
      },
    ]);

    // F) Batch with one good row and one failing row (different-total itemized pair).
    const batchRes = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [
        { questionId: rowBatchGood.id, keepId: batchOrder.shortcode },
        { questionId: rowDiff.id, keepId: diffOrderA.shortcode },
      ],
    });
    expect(batchRes.skipped).toEqual([
      expect.objectContaining({
        questionId: rowDiff.id,
        reason: "merge_failed",
      }),
    ]);
    expect(batchRes.merged).toHaveLength(1);
    expect(batchRes.merged[0]!.questionId).toBe(rowBatchGood.id);
    assertPlainRefusal(batchRes.skipped[0]!.detail);

    // Both different-total itemized orders stay live and their question stays open.
    const diffLive = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(
        sql`${purchase.id} IN (${diffOrderA.id}::uuid, ${diffOrderB.id}::uuid)`,
      );
    expect(diffLive).toHaveLength(2);
    expect(diffLive.every((r) => r.deletedAt === null)).toBe(true);
    const [diffQ] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, rowDiff.id));
    expect(diffQ?.status).toBe("open");

    // A void charge no longer counts as a live bank match -> refused as stale evidence, not folded.
    const setSameBankStatus = (status: "posted" | "void") =>
      getDb(ctx.db)
        .update(financialTransaction)
        .set({ status })
        .where(
          sql`${financialTransaction.id} IN (SELECT "transactionId" FROM "FinancialTransactionAllocation" WHERE "purchaseId" = ${sameBank.id}::uuid)`,
        );
    await setSameBankStatus("void");
    const voidRes = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: rowSame.id, keepId: sameOrder.shortcode }],
    });
    expect(voidRes.merged).toEqual([]);
    expect(voidRes.skipped[0]?.reason).toBe("stale_evidence");
    await setSameBankStatus("posted");

    // A) Single same-store placeholder -> merges to $45 spend and $45 allocated, preserves confirmsMerchant, undoable.
    const sameRes = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: rowSame.id, keepId: sameOrder.shortcode }],
    });
    expect(sameRes.skipped).toEqual([]);
    expect(sameRes.merged).toHaveLength(1);
    const sameTotals = await readSpendAndAlloc(sameOrder.id);
    expect(sameTotals.spendMinor).toBe(4_500n);
    expect(sameTotals.allocMinor).toBe(4_500n);
    expect(sameTotals.allocs[0]?.confirmsMerchant).toBe(true);

    // B) $100 order + $40 + $60 same-store placeholders -> ONE receipt, $100 spend and $100 allocated.
    const splitRes = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: rowSplit.id, keepId: splitOrder.shortcode }],
    });
    expect(splitRes.skipped).toEqual([]);
    expect(splitRes.merged).toHaveLength(1);
    const splitTotals = await readSpendAndAlloc(splitOrder.id);
    expect(splitTotals.spendMinor).toBe(10_000n);
    expect(splitTotals.allocMinor).toBe(10_000n);
    expect(splitTotals.allocs).toHaveLength(2);

    // C) Cross-store pair one day apart -> seller keeps items & store, marketplace charge moves over with confirmsMerchant=false.
    const crossRes = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: rowCross.id, keepId: crossOrder.shortcode }],
    });
    expect(crossRes.skipped).toEqual([]);
    expect(crossRes.merged).toHaveLength(1);
    const [crossSurvivor] = await getDb(ctx.db)
      .select({ vendorId: purchase.vendorId })
      .from(purchase)
      .where(eq(purchase.id, crossOrder.id));
    expect(crossSurvivor?.vendorId).toBe(sellerStore.id);
    const crossTotals = await readSpendAndAlloc(crossOrder.id);
    expect(crossTotals.spendMinor).toBe(7_500n);
    expect(crossTotals.allocMinor).toBe(7_500n);
    expect(crossTotals.allocs[0]?.confirmsMerchant).toBe(false);

    // Undo each merged row and verify full restoration + never relisted after re-sweep.
    for (const mergedRow of [
      sameRes.merged[0]!,
      splitRes.merged[0]!,
      crossRes.merged[0]!,
      batchRes.merged[0]!,
    ]) {
      const undo = await runUndoMerge(
        ctx.db,
        {
          entity: "purchase",
          id: mergedRow.survivor.id,
          receiptId: mergedRow.receiptId,
        },
        actor,
      );
      expect(undo.status).toBe("undone");
    }

    const restoredIds = [
      sameOrder.id,
      sameBank.id,
      splitOrder.id,
      split40.id,
      split60.id,
      crossOrder.id,
      crossBank.id,
      batchOrder.id,
      batchBank.id,
    ];
    const restoredRows = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(inArray(purchase.id, restoredIds));
    expect(restoredRows).toHaveLength(restoredIds.length);
    expect(restoredRows.every((r) => r.deletedAt === null)).toBe(true);

    const [restoredCrossBank] = await getDb(ctx.db)
      .select({ vendorId: purchase.vendorId })
      .from(purchase)
      .where(eq(purchase.id, crossBank.id));
    expect(restoredCrossBank?.vendorId).toBe(marketplaceStore.id);

    await sweepDuplicateTypePage(ctx.db, registry.get("purchase")!);
    const afterUndoRows = await listPurchaseRows();
    expect(
      findPurchaseRow(afterUndoRows, [sameOrder.shortcode, sameBank.shortcode]),
    ).toBeUndefined();
    expect(
      findPurchaseRow(afterUndoRows, [
        splitOrder.shortcode,
        split40.shortcode,
        split60.shortcode,
      ]),
    ).toBeUndefined();
    expect(
      findPurchaseRow(afterUndoRows, [
        crossOrder.shortcode,
        crossBank.shortcode,
      ]),
    ).toBeUndefined();
    expect(
      findPurchaseRow(afterUndoRows, [
        batchOrder.shortcode,
        batchBank.shortcode,
      ]),
    ).toBeUndefined();
  });

  it("reads legacy duplicateList metadata carrying aiNote without failing, refuses bulk keepSeparate on possible rows, and promotes/demotes a pair as order-number evidence changes", async () => {
    const { party, actor } = await createMemberContext();
    const activePurchaseType = { ...purchaseDuplicateType, active: true };
    const registry = createDuplicateTypeRegistry([
      activeVendorType,
      activePurchaseType,
    ]);

    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar Roasters",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Maple Clearinghouse",
    });
    const likelyStoreA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Harbor Books",
    });
    const likelyStoreB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Harbor Books LLC",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Everyday Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });

    // Cross-store exact amount 3 days apart -> weak (`possible`), below $50 floor too.
    const unpaidOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-07-01",
      statedTotal: 2_450n,
      purchaserOverrideId: party.id,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: unpaidOrder.id,
      name: "Synthetic beans",
      cost: 2_450n,
      date: "2026-07-01",
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
      future: false,
    });
    const bankCharge = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-07-04",
      statedTotal: 2_450n,
      purchaserOverrideId: party.id,
    });
    const tx = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 2_450n,
      transactionDate: "2026-07-04",
      postedDate: "2026-07-04",
      merchant: storeB.name,
      proofTier: "proven",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: bankCharge.id,
      amountMinor: 2_450n,
    });

    await sweepDuplicateTypePage(ctx.db, activeVendorType);
    await sweepDuplicateTypePage(ctx.db, activePurchaseType);

    // 1. Simulate legacy stored `aiNote: null` on the open vendor row; read must still succeed and omit `aiNote`.
    const vendorKey = likelyDuplicateDedupeKey(
      canonicalPairKey("vendor", likelyStoreA.id, likelyStoreB.id),
    );
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({
        metadata: sql`jsonb_set(${needsYouQuestion.metadata}, '{duplicateList,aiNote}', 'null'::jsonb)`,
      })
      .where(eq(needsYouQuestion.dedupeKey, vendorKey));

    const initialList = await readLikelyDuplicatesList(ctx.db, registry);
    const vendorGroup = initialList.groups.find((g) => g.entity === "vendor")!;
    const purchaseGroup = initialList.groups.find(
      (g) => g.entity === "purchase",
    )!;
    expect(vendorGroup.rows).toHaveLength(1);
    expect(vendorGroup.rows[0]).not.toHaveProperty("aiNote");
    expect(purchaseGroup.rows).toHaveLength(0);
    expect(purchaseGroup.possibleRows).toHaveLength(1);
    expect(purchaseGroup.possibleRows[0]).not.toHaveProperty("aiNote");

    // Queue counts exclude the `possible` Purchase pair.
    const countsBefore = await countOpenNeedsYouQuestions(
      ctx.db,
      party.id,
      null,
      true,
    );
    expect(countsBefore.totalCount).toBe(1);

    // 2. Bulk keepSeparate refuses the `possible` row while applying the `likely` row.
    const bulkKeep = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        questionIds: [
          vendorGroup.rows[0]!.id,
          purchaseGroup.possibleRows[0]!.id,
        ],
      },
    );
    expect(bulkKeep.appliedIds).toEqual([vendorGroup.rows[0]!.id]);
    expect(bulkKeep.skipped).toEqual([
      expect.objectContaining({
        questionId: purchaseGroup.possibleRows[0]!.id,
        reason: "bulk_possible_refused",
      }),
    ]);

    // 3. Adding a shared order number promotes the Purchase pair into the queue and counts.
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "SYNTH-PROMOTE-1" })
      .where(inArray(purchase.id, [unpaidOrder.id, bankCharge.id]));
    await sweepDuplicateTypePage(ctx.db, activePurchaseType);

    const promotedList = await readLikelyDuplicatesList(ctx.db, registry, {
      entity: "purchase",
    });
    expect(promotedList.totalCount).toBe(1);
    expect(promotedList.possibleCount).toBe(0);
    expect(
      (await countOpenNeedsYouQuestions(ctx.db, party.id, null, true))
        .totalCount,
    ).toBe(1);

    // 4. Removing the order number demotes the pair back to `possible` and out of queue counts.
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: null })
      .where(inArray(purchase.id, [unpaidOrder.id, bankCharge.id]));
    await sweepDuplicateTypePage(ctx.db, activePurchaseType);

    const demotedList = await readLikelyDuplicatesList(ctx.db, registry, {
      entity: "purchase",
    });
    expect(demotedList.totalCount).toBe(0);
    expect(demotedList.possibleCount).toBe(1);
    expect(
      (await countOpenNeedsYouQuestions(ctx.db, party.id, null, true))
        .totalCount,
    ).toBe(0);

    // 5. Single-row keepSeparate on the `possible` pair succeeds and keeps it out on re-sweep.
    const singleKeep = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        questionIds: [demotedList.groups[0]!.possibleRows[0]!.id],
      },
    );
    expect(singleKeep.appliedIds).toHaveLength(1);
    expect(singleKeep.skipped).toEqual([]);
    await sweepDuplicateTypePage(ctx.db, activePurchaseType);
    const afterKeep = await readLikelyDuplicatesList(ctx.db, registry, {
      entity: "purchase",
    });
    expect(afterKeep.totalCount).toBe(0);
    expect(afterKeep.possibleCount).toBe(0);
  });
});
