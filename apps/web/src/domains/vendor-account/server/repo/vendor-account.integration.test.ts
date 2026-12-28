import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { readRunById } from "~/domains/run/server/repo/run";
import {
  readVendorAccount,
  setVendorAccountOwnerDefault,
  vendorAccountScaffold,
  foldVendorAccountsInto,
} from "~/domains/vendor-account/server/repo/vendor-account";
import {
  readMemberWorkCauses,
  readRecordWorkQueue,
} from "~/domains/work/server/service/work-queue-read";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  ledgerParty,
  run,
  vendor as vendorTable,
  vendorAccount,
} from "~/server/db/schema";
import { getEntityGraph } from "~/server/generic/entity-graph/repo/entity-graph";
import { getFilterOptions } from "~/server/generic/list/repo/filter-options";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import {
  lookupEntityLabels,
  lookupReferenceBuckets,
  type ReferenceLookupBucket,
  lookupEntityReferences,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

/**
 * `VendorAccount.lastRunAt` / `lastSuccessAt` are read from Run — the latest
 * start and the latest end of a completed run — so an account can never
 * disagree with the run history it summarizes.
 */
describe("vendor account run activity", () => {
  const ctx = withTestDb();

  it("rechecks the vendor and member when a parent changes and fences account Work", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic owner",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Another member",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic store",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: owner.id,
    });
    const current = async () =>
      (
        await readRecordWorkQueue(ctx.db, {
          id: account.shortcode,
          memberOnly: false,
          memberPartyId: null,
        })
      ).items.find((item) => item.key.startsWith("quality:vendorAccount:"));
    const vendorGap = async (member: typeof owner) =>
      (
        await readMemberWorkCauses(ctx.db, member.id, {
          reason: "vendor_account_vendor",
        })
      ).causes;
    await publishQualityFixtures(ctx.db, "vendorAccount");
    expect(await current()).toBeUndefined();
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ deletedAt: new Date() })
      .where(eq(vendorTable.id, vendor.id));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await current()).toMatchObject({
      name: "Synthetic store · Synthetic owner",
      reasonKeys: expect.arrayContaining(["vendor_account_vendor"]),
    });
    expect(await vendorGap(owner)).toMatchObject([{ count: 1 }]);
    expect(await vendorGap(other)).toEqual([]);
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ deletedAt: null })
      .where(eq(vendorTable.id, vendor.id));
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ deletedAt: new Date() })
      .where(eq(ledgerParty.id, owner.id));
    await drainFixtureDerivedWrites(ctx.db);
    expect((await current())?.reasonKeys).toEqual(
      expect.arrayContaining(["vendor_account_member"]),
    );
    expect((await current())?.reasonKeys).not.toContain(
      "vendor_account_vendor",
    );
  });

  // The preflight must match the index, including manually paused Runs, and
  // refuse before repointing either account's import history.
  it("refuses folding accounts with paused and running imports before the unique index fires", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic fold member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic keeper",
    });
    const loser = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic duplicate",
    });
    const keepAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: keeper.id,
      ledgerPartyId: party.id,
    });
    const loseAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: loser.id,
      ledgerPartyId: party.id,
    });
    const paused = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: loseAccount.id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused" })
      .where(eq(run.id, paused.id));
    await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: keepAccount.id,
    });
    await expect(
      withTransaction(ctx.db, (tx) =>
        foldVendorAccountsInto(tx, {
          keepVendorId: keeper.id,
          loserVendorIds: [loser.id],
          actor: ctx.actor,
        }),
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("have an active import Run"),
    });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, paused.id));
    expect(saved?.vendorAccountId).toBe(loseAccount.id);
    expect(saved?.status).toBe("paused");
  });

  // A manual pause stores the plain `paused` status; the account must still
  // refuse a second live import Run.
  it("counts a manually paused import as the account's one active Run", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic pause member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const store = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic paused store",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: party.id,
    });
    const paused = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused" })
      .where(eq(run.id, paused.id));
    await expect(
      startImportRunFixture(ctx.db, {
        ledgerPartyId: party.id,
        vendorAccountId: account.id,
      }),
    ).rejects.toMatchObject({
      cause: { constraint: "Run_one_active_vendor_account_key" },
    });
    expect(
      await getDb(ctx.db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.vendorAccountId, account.id)),
    ).toEqual([{ status: "paused" }]);
  });

  it("reads lastRunAt and lastSuccessAt from the account's runs", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Activity member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Activity vendor",
      website: "https://shop.example.test/orders",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });

    const before = await readVendorAccount(ctx.db, account.shortcode);
    expect(before?.lastRunAt).toBeNull();
    expect(before?.lastSuccessAt).toBeNull();
    expect(
      (
        await vendorAccountScaffold.read(ctx.db, {
          filters: { lastRunAtPresenceFilter: "none" },
          sorts: [],
          pagination: { pageIndex: 0, pageSize: 50 },
        })
      ).data.map(({ id }) => id),
    ).toEqual([account.shortcode]);

    const started = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    // UTC April 1 is still March 31 for the household's range and group.
    await getDb(ctx.db)
      .update(run)
      .set({ startedAt: new Date("2026-04-01T00:30:00.000Z") })
      .where(eq(run.id, started.id));
    const [row] = await getDb(ctx.db)
      .select({ startedAt: run.startedAt })
      .from(run)
      .where(eq(run.id, started.id));
    const running = await readVendorAccount(ctx.db, account.shortcode);
    expect(running?.lastRunAt).toEqual(row?.startedAt);
    expect(running?.lastSuccessAt).toBeNull();
    const march = await vendorAccountScaffold.read(ctx.db, {
      filters: withListGroupBy(
        { lastRunAtFrom: "2026-03-31", lastRunAtTo: "2026-03-31" },
        [{ key: "lastRunAt", bucket: "day" }],
      ),
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(march.data.map(({ id }) => id)).toEqual([account.shortcode]);
    expect(march.groups).toMatchObject([{ path: ["2026-03-31"], count: 1 }]);
    expect(
      await vendorAccountScaffold.countBy(ctx.db, {}, "lastRunAt"),
    ).toMatchObject({ kind: "range", min: "2026-03-31", max: "2026-03-31" });
    expect(
      (
        await vendorAccountScaffold.read(ctx.db, {
          filters: { lastRunAtFrom: "2026-04-01", lastRunAtTo: "2026-04-01" },
          sorts: [],
          pagination: { pageIndex: 0, pageSize: 50 },
        })
      ).data,
    ).toEqual([]);

    const endedAt = new Date("2026-06-01T12:00:00.000Z");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt })
      .where(eq(run.id, started.id));
    const done = await readVendorAccount(ctx.db, account.shortcode);
    expect(done?.lastSuccessAt).toEqual(endedAt);
  });
});

/**
 * Failure modes: account creation drops vendor/member ownership or the
 * inventory-owner default; a created account fails to scope its import Run;
 * browser-domain metadata triggers an automatic vendor classification.
 */
describe("vendor account creation persistence", () => {
  const ctx = withTestDb();

  it("persists owner defaults and keeps the created account on its import Run", async () => {
    const { row: party } = await findOrCreateWithShortcode(
      ctx.db,
      "ledgerParty",
      {
        where: eq(ledgerParty.userId, ctx.actor.userId),
        values: () => ({
          name: "Import owner member",
          kind: "member" as const,
          userId: ctx.actor.userId,
        }),
      },
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Import owner vendor",
      browserDomains: ["shop.example.test"],
    });
    const { entityKernelContextSchema } =
      await import("~/server/entity-kernel/adapter");
    const { executeEntity } = await import("~/server/entity-kernel/execute");
    const { requireActor } = await import("~/server/http/request-context");
    const { createTestRequestContext } =
      await import("~/server/testing/request-context");
    const kernel = entityKernelContextSchema.parse(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    const created = await executeEntity(kernel, {
      action: "create",
      entity: "vendorAccount",
      data: {
        vendorId: parseShortcodeFor("vendor", vendor.shortcode),
        ledgerPartyId: parseShortcodeFor("ledgerParty", party.shortcode),
        inventoryOwnerDefaultEnabled: true,
        standingMailPurchaser: false,
      },
    });

    const [createdRow] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.shortcode, created.item.id));
    if (!createdRow)
      throw new Error("Created vendor account was not persisted");
    const [persistedAccount] = await getDb(ctx.db)
      .select({
        vendorId: vendorAccount.vendorId,
        ledgerPartyId: vendorAccount.ledgerPartyId,
        inventoryOwnerDefaultEnabled:
          vendorAccount.inventoryOwnerDefaultEnabled,
      })
      .from(vendorAccount)
      .where(eq(vendorAccount.id, createdRow.id));
    expect(
      (await readVendorAccount(ctx.db, created.item.id))?.displayName,
    ).toBe("Import owner vendor · Import owner member");
    expect(persistedAccount).toEqual({
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      inventoryOwnerDefaultEnabled: true,
    });

    const started = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: createdRow.id,
    });
    const [persistedRun] = await getDb(ctx.db)
      .select({
        vendorAccountId: run.vendorAccountId,
        ledgerPartyId: run.ledgerPartyId,
      })
      .from(run)
      .where(eq(run.id, started.id));
    expect(persistedRun).toEqual({
      vendorAccountId: createdRow.id,
      ledgerPartyId: party.id,
    });

    const [persistedVendor] = await getDb(ctx.db)
      .select({ orderEvidence: vendorTable.orderEvidence })
      .from(vendorTable)
      .where(eq(vendorTable.id, vendor.id));
    expect(persistedVendor?.orderEvidence).toBeNull();
  });
});

/**
 * Failure modes: an account title is a stored copy that goes stale when its
 * Vendor or member is renamed; list search, sort, reference lookups, Run
 * labels, the entity graph or filter-option rosters read a different label
 * than the account.
 */
describe("derived vendor account label", () => {
  const ctx = withTestDb();

  it("resolves computed titles, shortcode-only links and tombstones in one page", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Morgan",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example Store",
    });
    const archived = await insertWithShortcode(ctx.db, "vendor", {
      name: "Old Store",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: owner.id,
    });
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ deletedAt: new Date() })
      .where(eq(vendorTable.id, archived.id));
    const full = { needsName: true, needsEmoji: true, includeDeleted: false };
    const buckets: ReferenceLookupBucket[] = [
      { ...full, target: "vendorAccount", ids: [account.id], map: new Map() },
      {
        ...full,
        target: "ledgerParty",
        ids: [owner.id],
        needsName: false,
        needsEmoji: false,
        map: new Map(),
      },
      { ...full, target: "vendor", ids: [archived.id], map: new Map() },
      {
        ...full,
        target: "vendor",
        ids: [archived.id],
        includeDeleted: true,
        map: new Map(),
      },
    ];
    await lookupReferenceBuckets(ctx.db, buckets);
    expect(buckets.map(({ map }) => [...map.values()])).toMatchObject([
      [{ id: account.shortcode, name: "Example Store · Morgan" }],
      [{ id: owner.shortcode, name: null, emoji: null }],
      [],
      [{ id: archived.shortcode, name: "Old Store" }],
    ]);
  });

  it("reads the current vendor and member names everywhere the account is named", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Morgan",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const store = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example Store",
    });
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: "Zephyr Supply",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: member.id,
    });
    const second = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: other.id,
      ledgerPartyId: member.id,
    });
    const accountRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorAccountId: account.id,
    });

    await getDb(ctx.db)
      .update(vendorTable)
      .set({ name: "Renamed Store" })
      .where(eq(vendorTable.id, store.id));
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ name: "Avery" })
      .where(eq(ledgerParty.id, member.id));
    const expected = "Renamed Store · Avery";

    expect(
      (await readVendorAccount(ctx.db, account.shortcode))?.displayName,
    ).toBe(expected);
    const page = { pageIndex: 0, pageSize: 10 };
    const sorted = await vendorAccountScaffold.read(ctx.db, {
      filters: {},
      sorts: [{ orderBy: "displayName", direction: "desc" }],
      pagination: page,
    });
    expect(sorted.data.map((row) => row.displayName)).toEqual([
      "Zephyr Supply · Avery",
      expected,
    ]);
    const found = await vendorAccountScaffold.read(ctx.db, {
      filters: { search: "renamed store · av" },
      sorts: [],
      pagination: page,
    });
    expect(found.data.map((row) => row.id)).toEqual([account.shortcode]);
    const stale = await vendorAccountScaffold.read(ctx.db, {
      filters: { search: "Example Store" },
      sorts: [],
      pagination: page,
    });
    expect(stale.count).toBe(0);

    expect(
      (await lookupEntityReferences(ctx.db, "vendorAccount", [account.id])).get(
        account.id,
      )?.name,
    ).toBe(expected);
    expect([
      ...(
        await lookupEntityLabels(ctx.db, [
          { entity: "vendorAccount", id: second.id },
        ])
      ).values(),
    ]).toEqual(["Zephyr Supply · Avery"]);
    expect((await readRunById(ctx.db, accountRun.id)).vendorAccountLabel).toBe(
      expected,
    );
    const graph = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "vendorAccount", entityId: account.shortcode }],
      relationshipKeys: [],
    });
    expect(graph.nodes.map((node) => node.label)).toEqual([expected]);
    const options = await getFilterOptions(ctx.db, {
      source: "entity",
      entity: "vendorAccount",
      search: "renamed",
      selectedIds: [],
      limit: 25,
      include: [],
    });
    expect(options.items).toEqual([{ id: account.shortcode, label: expected }]);
  });

  it("defaults inventoryOwnerDefaultEnabled to true and preserves opt-out when folding vendor accounts", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Opt-out member",
      kind: "member",
    });
    const keepVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Keep Store",
    });
    const mergeVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Merge Store",
    });
    const { entityKernelContextSchema } =
      await import("~/server/entity-kernel/adapter");
    const { executeEntity } = await import("~/server/entity-kernel/execute");
    const { requireActor } = await import("~/server/http/request-context");
    const { createTestRequestContext } =
      await import("~/server/testing/request-context");
    const kernel = entityKernelContextSchema.parse(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    const { vendorAccountCreateInput } =
      await import("@cubby/schemas/entities/vendorAccount");
    const created = await executeEntity(kernel, {
      action: "create",
      entity: "vendorAccount",
      data: vendorAccountCreateInput.parse({
        vendorId: parseShortcodeFor("vendor", keepVendor.shortcode),
        ledgerPartyId: parseShortcodeFor("ledgerParty", member.shortcode),
      }),
    });
    expect(created.item.inventoryOwnerDefaultEnabled).toBe(true);

    await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: mergeVendor.id,
      ledgerPartyId: member.id,
      inventoryOwnerDefaultEnabled: false,
    });
    const folded = await withTransaction(ctx.db, (tx) =>
      foldVendorAccountsInto(tx, {
        keepVendorId: keepVendor.id,
        loserVendorIds: [mergeVendor.id],
        actor: ctx.actor,
      }),
    );
    expect(folded).toEqual({ moved: 0, folded: 1 });
    expect(
      (await readVendorAccount(ctx.db, created.item.id))
        ?.inventoryOwnerDefaultEnabled,
    ).toBe(false);
  });

  it("guards setVendorAccountOwnerDefault against stale writes, member reassignment, and stale undo", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Guard Member",
      kind: "member",
    });
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other Guard Member",
      kind: "member",
    });
    const store = await insertWithShortcode(ctx.db, "vendor", {
      name: "Guard Supply",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: member.id,
      inventoryOwnerDefaultEnabled: true,
    });
    const vendorAccountId = parseShortcodeFor(
      "vendorAccount",
      account.shortcode,
    );
    const memberId = parseShortcodeFor("ledgerParty", member.shortcode);

    const toggled = await setVendorAccountOwnerDefault(
      ctx.db,
      {
        vendorAccountId,
        enabled: false,
        expectedEnabled: true,
        expectedLedgerPartyId: memberId,
      },
      ctx.actor,
    );
    expect(toggled.message).toBe(
      "Stopped defaulting owner from Guard Supply · Guard Member",
    );
    expect(toggled.undo).toMatchObject({
      vendorAccountId,
      enabled: true,
      expectedEnabled: false,
      expectedLedgerPartyId: memberId,
    });

    // Stale inspector trying the same toggle is refused instead of succeeding with an unsafe undo.
    await expect(
      setVendorAccountOwnerDefault(
        ctx.db,
        {
          vendorAccountId,
          enabled: false,
          expectedEnabled: true,
          expectedLedgerPartyId: memberId,
        },
        ctx.actor,
      ),
    ).rejects.toThrow("changed since you looked");

    // Valid undo succeeds while nothing else modified the account.
    const undone = await setVendorAccountOwnerDefault(
      ctx.db,
      toggled.undo!,
      ctx.actor,
    );
    expect(undone.undo).toBeNull();
    expect(
      (await readVendorAccount(ctx.db, vendorAccountId))
        ?.inventoryOwnerDefaultEnabled,
    ).toBe(true);

    // Reassigning the account to another member blocks a stale forward toggle even when the boolean still matches.
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ ledgerPartyId: otherMember.id })
      .where(eq(vendorAccount.id, account.id));
    await expect(
      setVendorAccountOwnerDefault(
        ctx.db,
        {
          vendorAccountId,
          enabled: false,
          expectedEnabled: true,
          expectedLedgerPartyId: memberId,
        },
        ctx.actor,
      ),
    ).rejects.toThrow("changed since you looked");

    // If another member edits the account after a toggle, stale undo is refused.
    const otherMemberId = parseShortcodeFor(
      "ledgerParty",
      otherMember.shortcode,
    );
    const secondToggle = await setVendorAccountOwnerDefault(
      ctx.db,
      {
        vendorAccountId,
        enabled: false,
        expectedEnabled: true,
        expectedLedgerPartyId: otherMemberId,
      },
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({
        standingMailPurchaser: true,
        updatedAt: new Date(Date.now() + 5000),
      })
      .where(eq(vendorAccount.id, account.id));
    await expect(
      setVendorAccountOwnerDefault(ctx.db, secondToggle.undo!, ctx.actor),
    ).rejects.toThrow("undo was skipped");
  });
});
