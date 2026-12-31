import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
} from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { mealContract } from "~/domains/meal/meal.contract";
import { createPlace, mergePlaces } from "~/domains/place/server/repo/place";
import { applySourceIdentity } from "~/domains/transaction-import/server/repo/source-identity-stages";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  financialTransaction,
  image,
  meal,
  place,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { executeOperation } from "~/server/operation-runtime/operation.server";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";
import { createTestRequestContext } from "~/server/testing/request-context";

import { copyMealRange, duplicateMeal } from "./copy";
import {
  createMealWithEntityId,
  deleteMeals,
  readMealById,
  updateMeal,
} from "./crud";
import { linkMealRestaurant } from "./link-restaurant";
import {
  mealChargeRowsSql,
  readMealPhotoShelfContext,
} from "./photo-shelf-context";

const date = "2026-05-04";
const nextDay = "2026-05-05";
const poi = {
  name: "Synthetic Bistro",
  latitude: 42,
  longitude: -71,
  address: "100 Example Street",
  city: "Sample City",
};

describe("meal restaurant and charge links", () => {
  const ctx = withTestDb();
  const db = () => getDb(ctx.db);
  const loadMeal = async (id: typeof meal.$inferSelect.id) => {
    const [row] = await db().select().from(meal).where(eq(meal.id, id));
    return row!;
  };
  const seed = async (
    rows: Partial<SourceTransactionRecordInput>[],
    fingerprint = crypto.randomUUID(),
    source: "bank-csv" | "monarch" = "bank-csv",
  ) => {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source,
          label: "Synthetic statement",
          fingerprint,
          dateKind: "transaction",
          rowCountDeclared: rows.length,
        },
        rows: rows.map((row, index) => ({
          rowPosition: index + 1,
          accountDescriptor: "Synthetic card",
          statementDate: date,
          providerAmount: -17,
          merchant: poi.name,
          rawDescription: "SYNTHETIC BISTRO",
          providerStatus: "posted",
          ...row,
        })),
      }),
      ctx.actor,
    );
    return db()
      .select()
      .from(sourceTransactionRecord)
      .orderBy(sourceTransactionRecord.rowPosition);
  };
  const shelf = (includeHome = false) =>
    readMealPhotoShelfContext(ctx.db, { from: date, to: date, includeHome });

  it("uses the source day and descriptor, then ignores withdrawn and ignored anchors", async () => {
    const [
      unbooked,
      booked,
      ,
      ,
      ,
      ,
      ignored,
      withdrawn,
      transfer,
      cardPayment,
    ] = await seed([
      {
        sourceCategory: "Credit Card Payment",
        merchant: "Farm to Table",
        rawDescription: "FARM TO TABLE",
      },
      { statementDate: nextDay, merchant: "Synthetic Diner" },
      { providerAmount: 17 },
      { rawDescription: 'VENMO Synthetic Person "dinner share"' },
      { rawDescription: "UBR * PENDING synthetic" },
      { statementDate: "2026-05-06" },
      { merchant: "Ignored synthetic charge" },
      { merchant: "Withdrawn synthetic charge" },
      { rawDescription: "ONLINE TRANSFER TO XXXX1234" },
      { rawDescription: "CARD CREDIT CRD EPAY" },
    ]);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "bank_account", accountType: "checking" },
    });
    const booking = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "observed",
      amount: 17,
      sourceRefs: [],
    });
    await db()
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: booking.entityId })
      .where(eq(sourceTransactionRecord.id, booked!.id));
    await db()
      .update(sourceTransactionRecord)
      .set({
        disposition: "ignored",
        dispositionReason: "not_a_purchase",
        dispositionNote: "Synthetic exclusion",
      })
      .where(eq(sourceTransactionRecord.id, ignored!.id));
    await db()
      .update(sourceTransactionRecord)
      .set({ withdrawnAt: new Date(), withdrawalImportId: withdrawn!.batchId })
      .where(eq(sourceTransactionRecord.id, withdrawn!.id));
    for (const row of [transfer!, cardPayment!]) {
      await db()
        .update(sourceTransactionRecord)
        .set({ accountId: account.entityId })
        .where(eq(sourceTransactionRecord.id, row.id));
    }
    const plans = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return tx.execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${mealChargeRowsSql(sql`SELECT ${unbooked!.id}::uuid`)}`,
      );
    });
    const plan = JSON.stringify(plans);
    expect(plan).toContain("FinancialEvidenceAlias_event_idx");
    expect(plan).toContain("FinancialEvidenceAlias_lookup_idx");
    expect(plan).toMatch(/eventId.{1,4} = o\.id/);
    expect(plan).not.toMatch(
      /"Node Type":"Seq Scan"[^{}]*"Relation Name":"FinancialEvidenceAlias"/,
    );

    expect((await shelf()).charges).toEqual([
      expect.objectContaining({
        sourceTransactionRecordId: unbooked!.shortcode,
        statementDate: date,
        amount: 17,
      }),
      expect.objectContaining({
        sourceTransactionRecordId: booked!.shortcode,
        statementDate: nextDay,
        amount: 17,
      }),
    ]);
  });

  it("keeps a distinct provider charge across syncs and flags cross-source overlap", async () => {
    const [morning] = await seed(
      [{ providerTransactionId: "synthetic-morning" }],
      undefined,
      "monarch",
    );
    await seed(
      [{ providerTransactionId: "synthetic-afternoon" }],
      undefined,
      "monarch",
    );
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic shared card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const booking = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "observed",
      amount: 17,
      sourceRefs: [],
    });
    await db()
      .update(sourceTransactionRecord)
      .set({ accountId: account.entityId });
    await db()
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: booking.entityId })
      .where(eq(sourceTransactionRecord.id, morning!.id));
    const distinct = (await shelf()).charges;
    expect(distinct).toHaveLength(2);
    expect(distinct.map((row) => row.ambiguousGroupKey)).toEqual([null, null]);
    await seed([{}]);
    await db()
      .update(sourceTransactionRecord)
      .set({ accountId: account.entityId });
    const crossSource = (await shelf()).charges;
    expect(crossSource).toHaveLength(3);
    expect(crossSource[0]!.ambiguousGroupKey).toBeTruthy();
    expect(new Set(crossSource.map((row) => row.ambiguousGroupKey)).size).toBe(
      1,
    );
  });

  it("excludes unmapped payment-app accounts and checking movements while keeping merchant purchases", async () => {
    const merchantNames = [
      "Farm to Table",
      "Sushi to Go",
      'Cafe "Roma"',
      "Synthetic Checkout",
    ];
    const checking = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "bank_account", accountType: "checking" },
    });
    const app = {
      accountDescriptor: "Venmo",
      merchant: "Synthetic Person",
      rawDescription: "Synthetic Person",
    };
    const purchases = merchantNames.map((merchant) => ({
      merchant,
      rawDescription: merchant,
    }));
    purchases[3]!.rawDescription = "PAYPAL PP* SYNTHETIC CHECKOUT";
    const movements = [
      "Splitwise transfer",
      "CREDIT CRD AUTOPAY",
      "CREDIT CRD EPAY",
      "CRCARDPMT",
      "AMEX EPAYMENT",
      "WIRE TRANSFER",
      "ONLINE TRANSFER",
      "ACH TRANSFER",
      "INTERNAL TRANSFER",
    ];
    const debit = [
      "POS DEBIT",
      "DEBIT CARD PURCHASE",
      "CHECKCARD",
      "DBT CRD",
      "VISA DDA PUR",
    ];
    const rows = await seed([
      app,
      ...purchases,
      ...movements.map((rawDescription) => ({ rawDescription })),
      ...debit.map((prefix) => ({
        rawDescription: `${prefix} SYNTHETIC BISTRO`,
      })),
    ]);
    for (const row of rows.slice(1)) {
      await db()
        .update(sourceTransactionRecord)
        .set({ accountId: checking.entityId })
        .where(eq(sourceTransactionRecord.id, row.id));
    }
    expect(
      (await shelf()).charges
        .map((charge) => charge.sourceTransactionRecordId)
        .sort(),
    ).toEqual(
      [...rows.slice(1, 5), ...rows.slice(5 + movements.length)]
        .map((row) => row.shortcode)
        .sort(),
    );
  });

  it("keeps separate statement positions and flags possible twins across snapshots", async () => {
    const sameSnapshot = await seed([{}, {}]);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic card label",
      identity: { kind: "credit_card", network: "visa" },
    });
    const assign = async (rows: typeof sameSnapshot) => {
      for (const row of rows) {
        await db()
          .update(sourceTransactionRecord)
          .set({ accountId: account.entityId })
          .where(eq(sourceTransactionRecord.id, row.id));
      }
    };
    await assign(sameSnapshot);
    const first = (await shelf()).charges;
    expect(first).toHaveLength(2);
    expect(first.every((row) => row.ambiguousGroupKey === null)).toBe(true);
    await assign(await seed([{}]));
    const second = (await shelf()).charges;
    expect(second).toHaveLength(3);
    expect(
      second.every(
        (row) =>
          row.ambiguousGroupKey && row.accountLabel === "Synthetic card label",
      ),
    ).toBe(true);
    const booking = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "observed",
      amount: 17,
      sourceRefs: [],
    });
    await db()
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: booking.entityId })
      .where(eq(sourceTransactionRecord.id, sameSnapshot[0]!.id));
    const afterBooking = (await shelf()).charges;
    expect(afterBooking).toHaveLength(3);
    expect(afterBooking.every((row) => row.ambiguousGroupKey)).toBe(true);
  });

  it("keeps member edits, retries identically, and leaves ledger and meal cost intact", async () => {
    const [first, second] = await seed([{}, { merchant: "Synthetic Diner" }]);
    const existing = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", { date, name: "Member label", mealKind: "takeout" }),
      ctx.actor,
    );
    const sourceCode = parseShortcodeFor(
      "sourceTransactionRecord",
      first!.shortcode,
    );
    const input = {
      idempotencyKey: "synthetic-restaurant-retry",
      mealId: existing.output.id,
      sourceTransactionRecordId: sourceCode,
      place: { kind: "poi" as const, ...poi },
      setName: poi.name,
      setMealKind: "eating_out" as const,
    };
    const call = () =>
      executeOperation({
        operation: "meal.linkRestaurant",
        type: "mutation",
        input,
        inputSchema: mealContract.ops.linkRestaurant.input,
        outputSchema: mealContract.ops.linkRestaurant.output,
        request: {
          principal: systemPrincipal(
            requireActor(
              createTestRequestContext(ctx.db, {
                auth: { userId: ctx.actor.userId },
              }),
            ),
          ),
          headers: new Headers(),
          signal: new AbortController().signal,
        },
        run: (context, body) =>
          linkMealRestaurant(context.db, context.actorContext, body),
      });
    const [initial, retry] = await Promise.all([call(), call()]);
    expect(initial).toMatchObject({ ok: true });
    expect(retry).toEqual(initial);
    expect(await db().select().from(place)).toHaveLength(1);
    expect(await db().select().from(financialTransaction)).toEqual([]);
    const saved = await readMealById(ctx.db, existing.entityId);
    expect(saved).toMatchObject({
      name: "Member label",
      mealKind: "takeout",
      placeName: poi.name,
      chargeAmount: 17,
      chargeDate: date,
      sourceTransactionRecordId: sourceCode,
      cost: existing.output.cost,
    });
    await expect(
      linkMealRestaurant(ctx.db, ctx.actor, {
        ...input,
        place: {
          kind: "poi",
          ...poi,
          longitude: -72,
          address: "200 Example Street",
        },
      }),
    ).rejects.toThrow("different restaurant");
    await expect(
      linkMealRestaurant(ctx.db, ctx.actor, {
        ...input,
        sourceTransactionRecordId: parseShortcodeFor(
          "sourceTransactionRecord",
          second!.shortcode,
        ),
      }),
    ).rejects.toThrow("different card charge");
    expect(await db().select().from(place)).toHaveLength(1);
    await linkMealRestaurant(ctx.db, ctx.actor, { ...input, forceName: true });
    expect(await loadMeal(existing.entityId)).toMatchObject({ name: poi.name });
  });

  it("reuses a nearby alias without editing it and keeps branches separate", async () => {
    const named = await createPlace.read(
      ["id"],
      ctx.db,
      buildEntity("place", {
        name: "Synthetic Bistro East",
        aliases: [poi.name],
        latitude: 42,
        longitude: -71,
      }),
      ctx.actor,
    );
    const east = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", { date, restaurantPlace: poi }),
      ctx.actor,
    );
    const west = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date,
        restaurantPlace: {
          ...poi,
          longitude: -72,
          address: "200 Example Street",
        },
      }),
      ctx.actor,
    );
    expect((await loadMeal(east.entityId)).placeId).toBe(named.entityId);
    expect((await loadMeal(west.entityId)).placeId).not.toBe(named.entityId);
    const [reused] = await db()
      .select()
      .from(place)
      .where(eq(place.id, named.entityId));
    expect(reused).toMatchObject({
      name: "Synthetic Bistro East",
      address: null,
      aliases: [poi.name],
    });
  });

  it("compares both coordinates and street addresses when resolving a restaurant", async () => {
    const select = async (
      input: typeof poi & { region?: string; country?: string },
    ) => {
      const created = await createMealWithEntityId(
        ctx.db,
        buildEntity("meal", { date, restaurantPlace: input }),
        ctx.actor,
      );
      return (await loadMeal(created.entityId)).placeId;
    };
    const other = await createPlace.read(
      ["id"],
      ctx.db,
      buildEntity("place", { ...poi, kind: "other" }),
      ctx.actor,
    );
    const first = await select({
      ...poi,
      region: "California",
      country: "United States",
    });
    expect(first).not.toBe(other.entityId);
    expect(
      await select({
        ...poi,
        address: "100 Example St",
        region: "Sample Region",
        country: "US",
      }),
    ).toBe(first);
    expect(await select({ ...poi, region: "CA", country: "US" })).toBe(first);
    const noCoordinates = await createPlace.read(
      ["id"],
      ctx.db,
      buildEntity("place", {
        name: "Synthetic second location",
        address: poi.address,
        city: poi.city,
        region: "California",
      }),
      ctx.actor,
    );
    expect(
      await select({
        ...poi,
        name: "Synthetic second location",
        country: "United States",
      }),
    ).toBe(noCoordinates.entityId);
    expect(
      await select({
        ...poi,
        name: "Synthetic second location",
        city: "Elsewhere",
      }),
    ).not.toBe(noCoordinates.entityId);
    expect(await select({ ...poi, longitude: -72 })).not.toBe(first);
    expect(
      await select({ ...poi, address: "105 Example Street", city: "" }),
    ).not.toBe(first);
  });

  it("does not expose restaurant bind values when generic meal creation hits a database error", async () => {
    await expect(
      withTransaction(ctx.db, async (tx) => {
        await tx.execute(
          sql`ALTER TABLE "Place" ADD CONSTRAINT synthetic_place_failure CHECK (name <> 'Synthetic Bistro')`,
        );
        return createMealWithEntityId(
          databaseForTransaction(tx),
          buildEntity("meal", { date, restaurantPlace: poi }),
          ctx.actor,
        );
      }),
    ).rejects.toThrow(/^The restaurant could not be saved\.$/);
  });

  it("blocks live deletions, repoints deleted meals in a Place merge, and drops links on copy", async () => {
    const [anchor] = await seed([{}]);
    const created = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date,
        restaurantPlace: poi,
        sourceTransactionRecordId: parseShortcodeFor(
          "sourceTransactionRecord",
          anchor!.shortcode,
        ),
      }),
      ctx.actor,
    );
    const saved = (await readMealById(ctx.db, created.entityId))!;
    const keep = await createPlace.read(
      ["id"],
      ctx.db,
      buildEntity("place", { name: "Synthetic surviving restaurant" }),
      ctx.actor,
    );
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "place", [saved.placeId!]),
    ).rejects.toThrow(/meal/i);
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "sourceTransactionRecord", [
        anchor!.shortcode,
      ]),
    ).rejects.toThrow(/meal/i);
    const duplicated = await duplicateMeal(
      ctx.db,
      ctx.actor,
      created.entityId,
      nextDay,
    );
    const repeated = await copyMealRange(ctx.db, ctx.actor, {
      from: date,
      to: date,
      targetFrom: nextDay,
    });
    for (const id of [...duplicated.mealIds, ...repeated.mealIds]) {
      expect(await loadMeal(id)).toMatchObject({
        placeId: null,
        sourceTransactionRecordId: null,
      });
    }
    await updateMeal(
      ctx.db,
      created.entityId,
      { name: "A synthetic rename" },
      ctx.actor,
    );
    expect(await loadMeal(created.entityId)).toMatchObject({
      placeId: expect.any(String),
      sourceTransactionRecordId: anchor!.id,
    });
    await updateMeal(
      ctx.db,
      created.entityId,
      { sourceTransactionRecordId: null },
      ctx.actor,
    );
    expect(await loadMeal(created.entityId)).toMatchObject({
      sourceTransactionRecordId: null,
    });
    await deleteMeals(ctx.db, [created.entityId], ctx.actor);
    await mergePlaces(
      ctx.db,
      {
        keepId: parseShortcodeFor("place", keep.output.id),
        mergeIds: [saved.placeId!],
      },
      ctx.actor,
    );
    expect(await loadMeal(created.entityId)).toMatchObject({
      placeId: keep.entityId,
      deletedAt: expect.any(Date),
    });
  });

  it.each([false, true])(
    "protects the posted head even if the anchor observation is deleted (%s)",
    async (deleteAnchor) => {
      const ingest = (
        status: "pending" | "posted",
        providerAmount: number,
        day: string,
      ) =>
        recordSourceTransactionRecords(
          ctx.db,
          recordSourceTransactionRecordsInput.parse({
            import: {
              source: "monarch",
              label: "Synthetic live card",
              fingerprint: `synthetic-${status}`,
              dateKind: "transaction",
              rowCountDeclared: 1,
              observedAt: `${day}T12:00:00Z`,
            },
            rows: [
              {
                rowPosition: 1,
                accountDescriptor: "Synthetic card",
                statementDate: date,
                providerTransactionId: "synthetic-live-id",
                providerAccountId: "synthetic-card-id",
                providerData: {
                  transaction: {
                    id: "synthetic-live-id",
                    account_id: "synthetic-card-id",
                  },
                },
                providerStatus: status,
                providerAmount,
                merchant: poi.name,
                rawDescription: "SYNTHETIC BISTRO",
              },
            ],
          }),
          ctx.actor,
        );
      await ingest("pending", -17, date);
      const [anchor] = await db().select().from(sourceTransactionRecord);
      await ingest("posted", -21, nextDay);
      if (deleteAnchor) {
        await deleteThroughKernel(
          ctx.db,
          ctx.actor,
          "sourceTransactionRecord",
          [anchor!.shortcode],
        );
      }
      expect((await shelf()).charges).toContainEqual(
        expect.objectContaining({
          sourceTransactionRecordId: anchor!.shortcode,
          amount: 21,
        }),
      );
      const created = await createMealWithEntityId(
        ctx.db,
        buildEntity("meal", {
          date,
          sourceTransactionRecordId: parseShortcodeFor(
            "sourceTransactionRecord",
            anchor!.shortcode,
          ),
        }),
        ctx.actor,
      );
      const [posted] = await db()
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.providerStatus, "posted"));
      expect(posted?.id).not.toBe(anchor!.id);
      expect(posted?.eventId).toBe(anchor!.id);
      expect(await readMealById(ctx.db, created.entityId)).toMatchObject({
        sourceTransactionRecordId: anchor!.shortcode,
        chargeAmount: 21,
      });
      await expect(
        deleteThroughKernel(ctx.db, ctx.actor, "sourceTransactionRecord", [
          posted!.shortcode,
        ]),
      ).rejects.toThrow(/last usable observation/i);
      await db()
        .update(sourceTransactionRecord)
        .set({
          disposition: "ignored",
          dispositionReason: "not_a_purchase",
          dispositionNote: "Synthetic exclusion",
        })
        .where(eq(sourceTransactionRecord.id, anchor!.id));
      await expect(
        updateMeal(
          ctx.db,
          created.entityId,
          {
            name: "Synthetic rename",
            sourceTransactionRecordId: parseShortcodeFor(
              "sourceTransactionRecord",
              anchor!.shortcode,
            ),
          },
          ctx.actor,
        ),
      ).resolves.toMatchObject({ meal: { name: "Synthetic rename" } });
      await updateMeal(
        ctx.db,
        created.entityId,
        { sourceTransactionRecordId: null },
        ctx.actor,
      );
      await expect(
        deleteThroughKernel(ctx.db, ctx.actor, "sourceTransactionRecord", [
          posted!.shortcode,
        ]),
      ).resolves.toBeDefined();
    },
  );

  it("derives home from one usable attached point per meal and returns saved image codes", async () => {
    const today = householdLocalDate();
    const imageAt = async (lat: number, lng: number) => {
      const { id, shortcode } = await createUploadedImageRecord(ctx.db, {
        key: `tests/${crypto.randomUUID()}.jpg`,
        filename: "synthetic.jpg",
        contentType: "image/jpeg",
        size: 512,
      });
      await db()
        .update(image)
        .set({ captureLocation: { lat, lng, horizontalAccuracy: 8 } })
        .where(eq(image.id, id));
      return parseShortcodeFor("image", shortcode);
    };
    const attach = async (
      lat: number,
      lng: number,
      count = 1,
      mealKind: "cooked" | "takeout" = "cooked",
      daysAgo = 0,
    ) => {
      const pendingImageIds = await Promise.all(
        Array.from({ length: count }, () => imageAt(lat, lng)),
      );
      return createMealWithEntityId(
        ctx.db,
        buildEntity("meal", {
          date: shiftPlainDate(today, -daysAgo),
          mealKind,
          pendingImageIds,
        }),
        ctx.actor,
      );
    };
    await attach(43, -72, 7);
    await attach(43, -72, 1, "takeout");
    for (let i = 0; i < 4; i++)
      await attach(42 + i * 0.0001, -71, 1, "cooked", 4 * (i + 1));
    const current = () =>
      readMealPhotoShelfContext(ctx.db, {
        from: shiftPlainDate(today, -1),
        to: today,
      });
    expect((await current()).home).toBeNull();
    const latest = await attach(42.0004, -71);
    const result = await current();
    expect(result.home).toMatchObject({
      lat: expect.closeTo(42.0002, 5),
      lng: -71,
      radiusMeters: 150,
    });
    expect(result.linkedMealsNeedingInfo).toContainEqual(
      expect.objectContaining({
        mealId: latest.output.id,
        captureLocation: { lat: 42.0004, lng: -71, horizontalAccuracy: 8 },
        imageIds: [expect.stringMatching(/^IMG-/u)],
      }),
    );
    expect(
      (
        await readMealPhotoShelfContext(ctx.db, {
          from: today,
          to: today,
          includeHome: false,
        })
      ).home,
    ).toBeNull();
  });

  it("repoints a retired identity and follows reviewed replacements without looping", async () => {
    const [old, next, replacement] = await seed([
      {},
      { merchant: "Synthetic newer label" },
      { merchant: "Synthetic final label" },
    ]);
    const created = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date,
        restaurantPlace: poi,
        sourceTransactionRecordId: parseShortcodeFor(
          "sourceTransactionRecord",
          old!.shortcode,
        ),
      }),
      ctx.actor,
    );
    await withTransaction(ctx.db, (tx) =>
      applySourceIdentity(tx, ctx.actor, {
        writes: [
          {
            kind: "retire_owner",
            id: old!.id,
            set: {
              eventId: next!.id,
              retiredAt: new Date(),
              currentObservationId: null,
              acceptedTransactionId: null,
              supersededByEventId: next!.id,
            },
          },
          { kind: "move_evidence", from: old!.id, to: next!.id },
        ],
        result: { source: old!.source, chargeKey: next!.shortcode },
      }),
    );
    expect((await loadMeal(created.entityId)).sourceTransactionRecordId).toBe(
      next!.id,
    );
    await db()
      .update(sourceTransactionRecord)
      .set({ supersededByEventId: replacement!.id })
      .where(eq(sourceTransactionRecord.id, next!.id));
    expect(
      (await readMealById(ctx.db, created.entityId))?.sourceTransactionRecordId,
    ).toBe(replacement!.shortcode);
    expect((await shelf()).charges).toContainEqual(
      expect.objectContaining({
        sourceTransactionRecordId: replacement!.shortcode,
        matchedPlace: expect.objectContaining({ name: poi.name }),
      }),
    );
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "sourceTransactionRecord", [
        replacement!.shortcode,
      ]),
    ).rejects.toThrow(/meal/i);
    await db()
      .update(sourceTransactionRecord)
      .set({ supersededByEventId: next!.id })
      .where(eq(sourceTransactionRecord.id, replacement!.id));
    expect(
      (await readMealById(ctx.db, created.entityId))?.sourceTransactionRecordId,
    ).toBeNull();
  });
});
