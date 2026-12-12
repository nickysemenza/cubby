import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RepositoryQueryTransaction } from "~/server/db/repository-access.boundary";
import { entityIdentity, ingredient } from "~/server/db/schema";

import { findOrCreateWithShortcode } from "./shortcode-utils";

type StoredIngredient = {
  id: string;
  shortcode: string;
  name: string;
  aliases: string[];
  recipeId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

const uniqueViolation = (constraint: string) =>
  Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    {
      code: "23505",
      constraint,
    },
  );

/**
 * In-memory simulator of a single Postgres transaction connection with LIFO
 * savepoints. Deliberately throws if two sibling savepoints overlap concurrently
 * on the same connection — reproducing the exact `SAVEPOINT sp1` collision that
 * aborts real Postgres transactions under `Promise.all`.
 */
function createSavepointCheckingTx(options?: {
  /** Simulate an external concurrent transaction committing before the first insert. */
  externalWinnerOnFirstInsert?: () => StoredIngredient;
}) {
  const rows: StoredIngredient[] = [];
  const externalCommittedRows: StoredIngredient[] = [];
  const identities = new Set<string>();
  let activeSavepoints = 0;
  let maxConcurrentSavepoints = 0;
  let savepointCount = 0;
  let externalRaceTriggered = false;

  const visibleRows = () => [...externalCommittedRows, ...rows];

  const makeTx = (): RepositoryQueryTransaction & {
    transaction: <T>(
      run: (sp: RepositoryQueryTransaction) => Promise<T>,
    ) => Promise<T>;
  } => {
    const tx = {
      rollback() {
        throw new Error("rollback");
      },
      select() {
        return {
          from() {
            return {
              where() {
                return {
                  limit: async () => {
                    // Yield so unserialized concurrent callers interleave here.
                    await Promise.resolve();
                    return visibleRows().slice(0, 1);
                  },
                };
              },
            };
          },
        };
      },
      insert(table: unknown) {
        return {
          values(rawValues: unknown) {
            const list = Array.isArray(rawValues) ? rawValues : [rawValues];
            if (table === entityIdentity) {
              return Promise.resolve().then(() => {
                for (const item of list as Array<{ id: string }>) {
                  identities.add(item.id);
                }
                return [];
              });
            }
            return {
              returning: async () => {
                await Promise.resolve();
                if (
                  options?.externalWinnerOnFirstInsert &&
                  !externalRaceTriggered
                ) {
                  externalRaceTriggered = true;
                  externalCommittedRows.push(
                    options.externalWinnerOnFirstInsert(),
                  );
                  throw uniqueViolation("Ingredient_recipeId_key");
                }
                const inserted: StoredIngredient[] = [];
                for (const raw of list as Array<{
                  id: string;
                  shortcode: string;
                  name: string;
                  aliases?: string[];
                  recipeId?: string | null;
                }>) {
                  if (
                    raw.recipeId &&
                    visibleRows().some(
                      (existing) =>
                        existing.recipeId === raw.recipeId &&
                        existing.deletedAt === null,
                    )
                  ) {
                    throw uniqueViolation("Ingredient_recipeId_key");
                  }
                  const now = new Date();
                  const row: StoredIngredient = {
                    id: raw.id,
                    shortcode: raw.shortcode,
                    name: raw.name,
                    aliases: raw.aliases ?? [],
                    recipeId: raw.recipeId ?? null,
                    createdAt: now,
                    updatedAt: now,
                    deletedAt: null,
                  };
                  rows.push(row);
                  inserted.push(row);
                }
                return inserted;
              },
            };
          },
        };
      },
      async transaction<T>(
        run: (sp: RepositoryQueryTransaction) => Promise<T>,
      ): Promise<T> {
        if (activeSavepoints > 0) {
          throw new Error(
            "Overlapping SAVEPOINT sp1 detected on a single Postgres transaction",
          );
        }
        activeSavepoints += 1;
        savepointCount += 1;
        maxConcurrentSavepoints = Math.max(
          maxConcurrentSavepoints,
          activeSavepoints,
        );
        const rowsSnapshot = rows.length;
        const identitiesSnapshot = new Set(identities);
        try {
          return await run(tx as unknown as RepositoryQueryTransaction);
        } catch (error) {
          // Roll back savepoint state, preserving any earlier committed/released rows.
          rows.length = rowsSnapshot;
          identities.clear();
          for (const id of identitiesSnapshot) identities.add(id);
          throw error;
        } finally {
          activeSavepoints -= 1;
        }
      },
    };
    return tx as unknown as RepositoryQueryTransaction & {
      transaction: <T>(
        run: (sp: RepositoryQueryTransaction) => Promise<T>,
      ) => Promise<T>;
    };
  };

  return {
    tx: makeTx(),
    rows,
    identities,
    stats: () => ({ maxConcurrentSavepoints, savepointCount }),
  };
}

describe("findOrCreateWithShortcode transaction safety", () => {
  it("serializes concurrent findOrCreateWithShortcode calls on the same transaction without overlapping savepoints", async () => {
    const sim = createSavepointCheckingTx();
    const recipeId = testEntityId("recipe", "dup-subrecipe");
    const values = vi.fn(async () => {
      await Promise.resolve();
      return {
        name: "Recipe: Synthetic Spice Blend",
        aliases: [],
        recipeId,
      };
    });

    const [first, second] = await Promise.all([
      findOrCreateWithShortcode(sim.tx, "ingredient", {
        where: eq(ingredient.recipeId, recipeId),
        values,
      }),
      findOrCreateWithShortcode(sim.tx, "ingredient", {
        where: eq(ingredient.recipeId, recipeId),
        values,
      }),
    ]);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.row.id).toBe(first.row.id);
    expect(values).toHaveBeenCalledTimes(1);
    expect(sim.rows).toHaveLength(1);
    expect(sim.stats().maxConcurrentSavepoints).toBe(1);
    expect(sim.stats().savepointCount).toBe(1);
  });

  it("recovers from a cross-transaction 23505 via savepoint rollback without poisoning the enclosing transaction", async () => {
    const recipeId = testEntityId("recipe", "raced-subrecipe");
    const winnerId = testEntityId("ingredient", "winner-shadow");
    const winnerCode = testShortcode("ingredient", "winner-shadow");
    const sim = createSavepointCheckingTx({
      externalWinnerOnFirstInsert: () => ({
        id: winnerId,
        shortcode: winnerCode,
        name: "Recipe: Synthetic Raced Sauce",
        aliases: [],
        recipeId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }),
    });

    const result = await findOrCreateWithShortcode(sim.tx, "ingredient", {
      where: eq(ingredient.recipeId, recipeId),
      values: () => ({
        name: "Recipe: Synthetic Raced Sauce",
        aliases: [],
        recipeId,
      }),
    });

    expect(result.created).toBe(false);
    expect(result.row.id).toBe(winnerId);
    expect(result.row.shortcode).toBe(winnerCode);
    // Losing identity was rolled back with the savepoint.
    expect(sim.identities.size).toBe(0);
    // Enclosing transaction remains usable for subsequent calls.
    const repeat = await findOrCreateWithShortcode(sim.tx, "ingredient", {
      where: eq(ingredient.recipeId, recipeId),
      values: () => {
        throw new Error("Should find existing winner");
      },
    });
    expect(repeat).toMatchObject({ created: false, row: { id: winnerId } });
  });
});
