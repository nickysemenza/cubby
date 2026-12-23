import { entityRefKey } from "@cubby/schemas/entity";
/**
 * The shortcode invariants, against a real Postgres.
 *
 * These are DB-level guarantees, not TypeScript ones — the unique index is the
 * authority, and the point of most of these cases is that it holds the line.
 */
import type { LocationShortcode, ProductId } from "@cubby/schemas/identifiers";
import { locationType } from "@cubby/schemas/location-fields";
import { testEntityId } from "@cubby/schemas/testing";
import {
  PUBLIC_SHORTCODE_PREFIXES,
  generateShortcode,
  parseShortcodeFor,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vite-plus/test";

import { databaseForTransaction, getDb } from "~/server/db/helpers/core";
import { entityIdentity, location, product } from "~/server/db/schema";
import {
  insertPayloadWithIdentity,
  shortcodeGenerator,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { findPgError } from "~/server/errors/db-errors";
import {
  createLocationFixture as createLocation,
  createProductFixture as createProduct,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  lookupShortcodes,
  resolveLiveShortcode,
  resolveShortcode,
  resolveShortcodes,
} from "./shortcode-resolver";
import {
  findOrCreateWithShortcode,
  insertManyWithShortcode,
  insertWithShortcode,
  type ShortcodeGeneratorPort,
} from "./shortcode-utils";

interface PinnedShortcodeGenerator {
  readonly port: ShortcodeGeneratorPort;
  readonly pin: (shortcode: string) => void;
}

function createPinnedShortcodeGenerator(): PinnedShortcodeGenerator {
  let pinned: string | undefined;
  return {
    port: {
      generate(entity) {
        const shortcode = pinned;
        pinned = undefined;
        return shortcode === undefined
          ? generateShortcode(entity)
          : parseShortcodeFor(entity, shortcode);
      },
    },
    pin(shortcode) {
      pinned = shortcode;
    },
  };
}

describe("uniqueness spans soft-deleted rows", () => {
  const ctx = withTestDb();

  it("refuses to reissue a soft-deleted row's code", async () => {
    const created = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Old Shelf" }),
      ctx.actor,
    );
    const retired = created.id;

    await getDb(ctx.db)
      .update(location)
      .set({ deletedAt: new Date() })
      .where(eq(location.id, created.entityId));

    // The writer must see the tombstone. (Pinning the generator makes this
    // exact rather than probabilistic: it hands out the retired code first.)
    const generator = createPinnedShortcodeGenerator();
    generator.pin(retired);
    const replacement = await insertWithShortcode(
      ctx.db,
      "location",
      { name: "Other Shelf", type: "shelf" },
      generator.port,
    );
    expectTypeOf(replacement.shortcode).toEqualTypeOf<LocationShortcode>();
    expect(replacement.shortcode).not.toBe(retired);

    // And the index must reject it even if something bypassed the writer.
    // This is the case the old partial `WHERE deletedAt IS NULL` index allowed,
    // and how 269 production codes ended up owned by two rows.
    await expect(
      getDb(ctx.db)
        .insert(location)
        .values({ name: "New Shelf", type: "shelf", shortcode: retired }),
      // oxlint-disable-next-line vitest/require-to-throw-message -- The rejection itself is contractual; the exact message is intentionally not.
    ).rejects.toThrow();
  });
});

describe("insertWithShortcode", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());

  // With identity triggers absent, a payload must never precede its identity;
  // rejected payloads and losing find-or-create attempts must not reserve codes.
  it("commits the matching identity before the payload FK is checked", async () => {
    const created = await createProduct(
      ctx.db,
      makeProductInput({ name: "Transactional identity" }),
      ctx.actor,
    );
    const [identity] = await getDb(ctx.db)
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, created.entityId));
    expect(identity).toMatchObject({
      id: created.entityId,
      kind: "product",
      shortcode: created.id,
      deletedAt: null,
      mergedIntoId: null,
    });
  });

  /** Hands out these codes first, then random ones. */
  const drawing = (codes: string[]) =>
    vi.spyOn(shortcodeGenerator, "generate").mockImplementation((entity) => {
      const code = codes.shift();
      return code ? parseShortcodeFor(entity, code) : generateShortcode(entity);
    });
  const shelf = (name: string) => ({ name, type: "shelf" as const });

  it("draws again for the rows of one batch that share or hit a taken code", async () => {
    const { shortcode: taken } = await insertWithShortcode(
      ctx.db,
      "location",
      shelf("First"),
    );
    const twice = generateShortcode("location");
    const draw = drawing([twice, twice, taken]);
    const stored = await insertManyWithShortcode(ctx.db, "location", [
      shelf("Second"),
      shelf("Third"),
      shelf("Fourth"),
    ]);
    expect(stored.map(({ name }) => name)).toEqual([
      "Second",
      "Third",
      "Fourth",
    ]);
    const codes = stored.map(({ shortcode }) => shortcode);
    expect(codes).toContain(twice);
    expect(new Set([taken, ...codes]).size).toBe(4);
    // Only the two that lost drew again.
    expect(draw).toHaveBeenCalledTimes(5);
  });

  it("waits for a transaction that holds the drawn code, then draws again", async () => {
    const contested = generateShortcode("location");
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const row = await insertPayloadWithIdentity(
            tx,
            location,
            "location",
            { ...shelf("Holder"), shortcode: contested },
          );
          markWinnerReady();
          await releaseSignal;
          return row;
        }),
      loser: () => {
        drawing([contested]);
        return insertWithShortcode(ctx.db, "location", shelf("Waiter"));
      },
    });
    expect(winner.shortcode).toBe(contested);
    expect(loser.shortcode).not.toBe(contested);
  });

  it("still refuses a code its caller chose", async () => {
    const { shortcode } = await insertWithShortcode(
      ctx.db,
      "location",
      shelf("Taken"),
    );
    const draw = drawing([]);
    const error = await getDb(ctx.db)
      .transaction((tx) =>
        insertPayloadWithIdentity(tx, location, "location", {
          ...shelf("Fixed"),
          shortcode,
        }),
      )
      .catch((cause: unknown) => cause);
    expect(findPgError(error)).toMatchObject({
      code: "23505",
      constraint: "Entity_shortcode_unique",
    });
    expect(draw).not.toHaveBeenCalled();
  });

  it("asks for a retry when it finds no free code", async () => {
    const { shortcode } = await insertWithShortcode(
      ctx.db,
      "location",
      shelf("Everywhere"),
    );
    drawing(Array.from({ length: 10 }, () => shortcode));
    await expect(
      insertWithShortcode(ctx.db, "location", shelf("Nowhere")),
    ).rejects.toMatchObject({ reason: "DATABASE_WRITE_BUSY" });
    expect(
      await insertWithShortcode(ctx.db, "location", shelf("Nowhere")),
    ).toMatchObject({ name: "Nowhere" });
  });

  it.each(["transaction", "facade"])(
    "survives a collision inside an open %s",
    async (mode) => {
      // A 23505 would abort the CALLER's transaction, and every later statement
      // in it would fail with "current transaction is aborted". So: force a
      // collision inside a transaction, then keep using that same transaction.
      const squatter = await createProduct(
        ctx.db,
        makeProductInput({ name: "Squatter" }),
        ctx.actor,
      );
      const contested = squatter.id;
      const id = testEntityId("product", `collision-${mode}`);

      await getDb(ctx.db).transaction(async (tx) => {
        const generator = createPinnedShortcodeGenerator();
        generator.pin(contested);
        const created = await insertWithShortcode(
          mode === "facade" ? databaseForTransaction(tx) : tx,
          "product",
          {
            id,
            name: "Retried",
          },
          generator.port,
        );
        expect(created.shortcode).not.toBe(contested);
        expect(
          await tx
            .select()
            .from(entityIdentity)
            .where(eq(entityIdentity.id, id)),
        ).toMatchObject([
          { id, kind: "product", shortcode: created.shortcode },
        ]);

        // The caller's transaction is still alive.
        const rows = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(product);
        expect(rows[0]?.n).toBeGreaterThanOrEqual(2);
      });
    },
  );

  it("rolls back the identity on a rejected payload and preserves the SQL error without retrying", async () => {
    const id = testEntityId("location", "rejected-payload");
    let generated = 0;
    const generator: ShortcodeGeneratorPort = {
      generate(entity) {
        generated++;
        return generateShortcode(entity);
      },
    };
    await getDb(ctx.db).transaction(async (tx) => {
      const error = await insertWithShortcode(
        tx,
        "location",
        {
          id,
          name: "Invalid parent",
          type: "shelf",
          parentId: testEntityId("location", "missing-parent"),
        },
        generator,
      ).catch((cause: unknown) => cause);
      expect(findPgError(error)).toMatchObject({ code: "23503" });
      expect(generated).toBe(1);
      expect(
        await tx.select().from(entityIdentity).where(eq(entityIdentity.id, id)),
      ).toEqual([]);
      expect(
        await tx.select().from(location).where(eq(location.id, id)),
      ).toEqual([]);
    });
  });

  it("finds an existing payload without leaving a second identity", async () => {
    const values = { name: "Find or create identity", type: "shelf" as const };
    const first = await findOrCreateWithShortcode(ctx.db, "location", {
      where: eq(location.name, values.name),
      values: () => values,
    });
    const valuesAgain = vi.fn(() => values);
    const second = await findOrCreateWithShortcode(ctx.db, "location", {
      where: eq(location.name, values.name),
      values: valuesAgain,
    });
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, row: { id: first.row.id } });
    expect(valuesAgain).not.toHaveBeenCalled();
    expect(
      await getDb(ctx.db)
        .select()
        .from(entityIdentity)
        .where(eq(entityIdentity.id, first.row.id)),
    ).toMatchObject([{ kind: "location", shortcode: first.row.shortcode }]);
  });

  it("rolls back a losing find-or-create identity before returning the concurrent winner", async () => {
    const loserId = testEntityId("location", "merged-identity");
    const values = { name: "Concurrent identity", type: "shelf" as const };
    const result = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const row = await insertWithShortcode(tx, "location", values);
          markWinnerReady();
          await releaseSignal;
          return row;
        }),
      loser: () =>
        findOrCreateWithShortcode(ctx.db, "location", {
          where: eq(location.name, values.name),
          values: () => ({ ...values, id: loserId }),
        }),
    });
    expect(result.loser).toMatchObject({
      created: false,
      row: { id: result.winner.id },
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(entityIdentity)
        .where(eq(entityIdentity.id, loserId)),
    ).toEqual([]);
  });

  it("preserves an unrelated unique violation rather than retrying or reserving its code", async () => {
    await createLocation(
      ctx.db,
      makeLocationInput({ name: "Occupied identity name" }),
      ctx.actor,
    );
    const id = testEntityId("location", "deleted-identity");
    let generated = 0;
    const generator: ShortcodeGeneratorPort = {
      generate(entity) {
        generated++;
        return generateShortcode(entity);
      },
    };
    const error = await findOrCreateWithShortcode(
      ctx.db,
      "location",
      {
        where: eq(location.id, id),
        values: () => ({
          id,
          name: "Occupied identity name",
          type: locationType.parse("shelf"),
        }),
      },
      generator,
    ).catch((cause: unknown) => cause);
    expect(findPgError(error)).toMatchObject({
      code: "23505",
      constraint: "Location_name_key",
    });
    expect(generated).toBe(1);
    expect(
      await getDb(ctx.db)
        .select()
        .from(entityIdentity)
        .where(eq(entityIdentity.id, id)),
    ).toEqual([]);
  });
});

describe("resolution", () => {
  const ctx = withTestDb();

  it("resolves a canonical code, and its legacy spelling, to the same row", async () => {
    const created = await createProduct(
      ctx.db,
      makeProductInput({ name: "Canned Beans" }),
      ctx.actor,
    );
    const canonical = created.id;
    const legacy = `P-${canonical.slice(SHORTCODE_PREFIX.product.length)}`;

    const byCanonical = await resolveShortcode(ctx.db, canonical);
    expect(byCanonical).toEqual({ entity: "product", id: created.entityId });
    if (byCanonical?.entity === "product") {
      expectTypeOf(byCanonical.id).toEqualTypeOf<ProductId>();
    }
    expect(await resolveShortcode(ctx.db, legacy)).toEqual(byCanonical);
    expect(await resolveShortcode(ctx.db, ` ${legacy.toLowerCase()} `)).toEqual(
      byCanonical,
    );
  });

  it("returns null for a malformed or unknown code", async () => {
    expect(await resolveShortcode(ctx.db, "nonsense")).toBeNull();
    expect(await resolveShortcode(ctx.db, "PRD-0OIL")).toBeNull();
    expect(await resolveShortcode(ctx.db, "PRD-2222")).toBeNull();
  });

  it("batches a mixed-entity lookup and drops unresolvable codes", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "Rice" }),
      ctx.actor,
    );
    const loc = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Bin" }),
      ctx.actor,
    );

    const resolved = await resolveShortcodes(ctx.db, [
      prod.id,
      loc.id,
      "PRD-2222",
      "garbage",
    ]);
    expect(resolved.get(prod.id)).toEqual({
      entity: "product",
      id: prod.entityId,
    });
    expect(resolved.get(loc.id)).toEqual({
      entity: "location",
      id: loc.entityId,
    });
    expect(resolved.size).toBe(2);
  });

  it("looks codes back up from ids, keyed per entity", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "Flour" }),
      ctx.actor,
    );
    const loc = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Shelf" }),
      ctx.actor,
    );

    const codes = await lookupShortcodes(ctx.db, [
      { entity: "product", id: prod.entityId },
      { entity: "location", id: loc.entityId },
    ]);
    expect(codes.get(entityRefKey("product", prod.entityId))).toBe(prod.id);
    expect(codes.get(entityRefKey("location", loc.entityId))).toBe(loc.id);
  });

  it("resolveLiveShortcode pins the entity and excludes deleted rows", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "Lentils" }),
      ctx.actor,
    );
    const loc = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Crate" }),
      ctx.actor,
    );

    expect(await resolveLiveShortcode(ctx.db, prod.id, "product")).toBe(
      prod.entityId,
    );
    const legacy = `P-${prod.id.slice(SHORTCODE_PREFIX.product.length)}`;
    expect(await resolveLiveShortcode(ctx.db, legacy, "product")).toBe(
      prod.entityId,
    );

    // A real, resolvable code for the WRONG entity must not leak a uuid.
    expect(await resolveLiveShortcode(ctx.db, loc.id, "product")).toBeNull();

    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, prod.entityId));
    expect(await resolveLiveShortcode(ctx.db, prod.id, "product")).toBeNull();
  });
});

describe("schema-level invariants", () => {
  const ctx = withTestDb();

  it("has a non-partial unique index for every shortcode table", async () => {
    // A partial index would silently restore the pre-cutover hole: codes
    // becoming available again once their owner is soft-deleted.
    const found = await getDb(ctx.db).execute<{
      indexname: string;
      partial: boolean;
    }>(
      sql`
      SELECT indexname, indexdef LIKE '%WHERE%' AS partial
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname LIKE '%\\_shortcode\\_unique'
    `,
      "objects",
    );
    // One per payload table plus the identity table, which alone still holds
    // a hard-deleted payload's code.
    expect(found).toHaveLength(PUBLIC_SHORTCODE_PREFIXES.length + 1);
    expect(found.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        "LedgerTransfer_shortcode_unique",
        "Entity_shortcode_unique",
      ]),
    );
    for (const row of found) {
      expect(row.partial, `${row.indexname} must not be partial`).toBe(false);
    }
  });
});
