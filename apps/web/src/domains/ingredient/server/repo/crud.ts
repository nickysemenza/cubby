import type { DerivedNutritionMode, DerivedPart } from "@cubby/schemas/codec";
import {
  type IngredientId,
  type IngredientShortcode,
  parseShortcodeFor,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import { PRODUCT_CANDIDATES_PER_INGREDIENT } from "@cubby/schemas/ingredient";
import {
  rawIngredientDetail,
  rawIngredientWithRecipesAndProduct,
} from "@cubby/schemas/ingredient-raw-read";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { recordIngredientFoodEditReceipt } from "~/domains/nutrition/server/repo/food-edit-undo-record";
import { isPipeTableMetadata } from "~/lib/recipe-normalization";
import { wasm } from "~/lib/wasm";
import type { Database, DrizzleTransaction } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import {
  databaseForTransaction,
  unwrapDb,
  withTransactionDatabase,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyScope } from "~/server/db/money-lock";
import { ingredient, product } from "~/server/db/schema";
import {
  createEntityCrud,
  createEntityReader,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import {
  lexicalEligibility,
  lexicalRelevance,
} from "~/server/generic/search/repo/search-lexical";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  areIncompatibleIngredientForms,
  isSafeIngredientAlias,
} from "./alias-guard";
import { buildIngredientWhere } from "./internal-types";
import { ingredientScaffold } from "./search";

type IngredientPreparedUpdate = Awaited<
  ReturnType<typeof ENTITY_STORED_WRITES.ingredient.updateById>
>["data"];

type DerivedIngredientTriple = {
  derivedFromIngredientId: IngredientId | null;
  yieldFactor: number | null;
  nutritionMode: DerivedNutritionMode | null;
  /** Optional qualifier of the triple; only a derived ingredient has one. */
  derivedPart: DerivedPart | null;
};

async function validateDerivedIngredientTriple(
  tx: DrizzleTransaction,
  selfId: IngredientId | null,
  triple: DerivedIngredientTriple,
): Promise<void> {
  const { derivedFromIngredientId, yieldFactor, nutritionMode, derivedPart } =
    triple;
  if (derivedFromIngredientId === null && derivedPart !== null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "derivedPart can only be set on a derived ingredient (set derivedFromIngredientId, yieldFactor, and nutritionMode too).",
    );
  }
  const allNull =
    derivedFromIngredientId === null &&
    yieldFactor === null &&
    nutritionMode === null;
  if (allNull) return;

  if (
    derivedFromIngredientId === null ||
    yieldFactor === null ||
    nutritionMode === null
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "derivedFromIngredientId, yieldFactor, and nutritionMode must all be set together or all cleared.",
    );
  }
  if (!Number.isFinite(yieldFactor) || yieldFactor <= 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "yieldFactor must be a finite positive number (cooked grams / raw grams).",
    );
  }
  if (selfId !== null && derivedFromIngredientId === selfId) {
    throw createAppError(
      "SELF_DEPENDENCY",
      "An ingredient cannot derive from itself.",
    );
  }

  const [source] = await tx
    .select({
      id: ingredient.id,
      derivedFromIngredientId: ingredient.derivedFromIngredientId,
    })
    .from(ingredient)
    .where(
      and(eq(ingredient.id, derivedFromIngredientId), notDeleted(ingredient)),
    )
    .limit(1);
  if (!source) {
    throw createAppError(
      "INGREDIENT_NOT_FOUND",
      "Source ingredient for derivedFromIngredientId not found.",
    );
  }
  if (source.derivedFromIngredientId !== null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Derived ingredients are limited to depth 1 and cannot derive from another derived ingredient.",
    );
  }

  if (selfId !== null) {
    const [child] = await tx
      .select({ id: ingredient.id })
      .from(ingredient)
      .where(
        and(
          eq(ingredient.derivedFromIngredientId, selfId),
          notDeleted(ingredient),
        ),
      )
      .limit(1);
    if (child) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "An ingredient that other derived ingredients point to cannot itself become a derived ingredient (max depth 1).",
      );
    }
  }
}

const ingredientCrud = createEntityCrud({
  table: ingredient,
  entity: "ingredient",
  lock: true,
  scaffold: ingredientScaffold,
  output: rawIngredientWithRecipesAndProduct,
  toUpdate: (data: IngredientPreparedUpdate) => data,
});

export const readIngredientById = ingredientCrud.getByID;

/** One live Ingredient's record read, with its products' USDA foods. */
export const readIngredientDetail = createEntityReader({
  entity: "ingredient",
  scaffold: ingredientScaffold,
  output: rawIngredientDetail,
}).getByIDOrNull;

export const createIngredient = ingredientCrud.createWriter(
  async (
    tx,
    data: Parameters<typeof ENTITY_STORED_WRITES.ingredient.create>[1],
  ) => {
    const values = await ENTITY_STORED_WRITES.ingredient.create(tx, data);
    if (values.derivedFromIngredientId != null) {
      await acquireMoneyScope(tx, ["ingredient:derivation"]);
    }
    await validateDerivedIngredientTriple(tx, null, {
      derivedFromIngredientId: values.derivedFromIngredientId ?? null,
      yieldFactor: values.yieldFactor ?? null,
      nutritionMode: values.nutritionMode ?? null,
      derivedPart: values.derivedPart ?? null,
    });
    return values;
  },
  (output) => output,
);

const baseUpdateIngredient = ingredientCrud.updateWriter(
  async (
    tx,
    id: IngredientId,
    data: Parameters<typeof ENTITY_STORED_WRITES.ingredient.updateById>[2],
  ) => {
    const prepared = await ENTITY_STORED_WRITES.ingredient.updateById(
      tx,
      id,
      data,
    );
    const nextData: IngredientPreparedUpdate = { ...prepared.data };
    const touchesDerived =
      nextData.derivedFromIngredientId !== undefined ||
      nextData.yieldFactor !== undefined ||
      nextData.nutritionMode !== undefined ||
      nextData.derivedPart !== undefined;
    if (touchesDerived) {
      await acquireMoneyScope(tx, ["ingredient:derivation"]);
      const [existing] = await tx
        .select({
          derivedFromIngredientId: ingredient.derivedFromIngredientId,
          yieldFactor: ingredient.yieldFactor,
          nutritionMode: ingredient.nutritionMode,
          derivedPart: ingredient.derivedPart,
        })
        .from(ingredient)
        .where(and(eq(ingredient.id, prepared.id), notDeleted(ingredient)))
        .limit(1);
      if (!existing) {
        throw createAppError(
          "INGREDIENT_NOT_FOUND",
          `Ingredient ${prepared.id} not found`,
        );
      }
      // Clearing derivedFromIngredientId to null also clears yieldFactor,
      // nutritionMode, and derivedPart unless explicitly provided, keeping the
      // derivation atomic.
      if (nextData.derivedFromIngredientId === null) {
        if (nextData.yieldFactor === undefined) nextData.yieldFactor = null;
        if (nextData.nutritionMode === undefined) nextData.nutritionMode = null;
        if (nextData.derivedPart === undefined) nextData.derivedPart = null;
      }
      const nextTriple: DerivedIngredientTriple = {
        derivedFromIngredientId:
          nextData.derivedFromIngredientId !== undefined
            ? nextData.derivedFromIngredientId
            : existing.derivedFromIngredientId,
        yieldFactor:
          nextData.yieldFactor !== undefined
            ? nextData.yieldFactor
            : existing.yieldFactor,
        nutritionMode:
          nextData.nutritionMode !== undefined
            ? nextData.nutritionMode
            : existing.nutritionMode,
        derivedPart:
          nextData.derivedPart !== undefined
            ? nextData.derivedPart
            : existing.derivedPart,
      };
      await validateDerivedIngredientTriple(tx, prepared.id, nextTriple);
    }
    return { id: prepared.id, data: nextData };
  },
  (output) => output,
);

const readIngredientFoodColumns = async (
  tx: DrizzleTransaction,
  id: IngredientId,
  lock = false,
) => {
  const query = unwrapDb(tx)
    .select({
      derivedFromIngredientId: ingredient.derivedFromIngredientId,
      yieldFactor: ingredient.yieldFactor,
      nutritionMode: ingredient.nutritionMode,
      derivedPart: ingredient.derivedPart,
      naKinds: ingredient.naKinds,
    })
    .from(ingredient)
    .where(and(eq(ingredient.id, id), notDeleted(ingredient)));
  const [row] = await (lock ? query.for("update") : query.limit(1));
  return row ?? null;
};

function ingredientPatchTouchesDerived(
  data: Parameters<typeof ENTITY_STORED_WRITES.ingredient.updateById>[2],
): boolean {
  return (
    data.derivedFromIngredientId !== undefined ||
    data.yieldFactor !== undefined ||
    data.nutritionMode !== undefined ||
    data.derivedPart !== undefined
  );
}

async function runIngredientUpdateWithReceipt<T>(
  db: Database | DrizzleTransaction,
  id: IngredientId,
  actor: Parameters<typeof baseUpdateIngredient>[3],
  touchesDerived: boolean,
  run: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> {
  return withTransactionOn(db, async (tx) => {
    // Follow ADR 0036 lock ordering: acquire the derivation money scope before
    // taking the Ingredient FOR UPDATE row lock so concurrent updateIngredient
    // and undoFoodEditReceipt cannot AB-BA deadlock.
    if (touchesDerived) {
      await acquireMoneyScope(tx, ["ingredient:derivation"]);
    }
    const beforeRow = await readIngredientFoodColumns(tx, id, true);
    const { result, auditIds } = await withAuditReceipts(() => run(tx));
    const afterRow = await readIngredientFoodColumns(tx, id, false);
    if (beforeRow && afterRow) {
      await recordIngredientFoodEditReceipt(tx, actor, {
        ingredientId: id,
        beforeRow,
        afterRow,
        auditLogId: auditIds.at(-1) ?? null,
      });
    }
    return result;
  });
}

const updateIngredientWithOutput: typeof baseUpdateIngredient.withOutput = (
  output,
  db,
  id,
  data,
  actor,
) =>
  runIngredientUpdateWithReceipt(
    db,
    id,
    actor,
    ingredientPatchTouchesDerived(data),
    (tx) => baseUpdateIngredient.withOutput(output, tx, id, data, actor),
  );

/** Ingredient imports can join the caller's transaction for atomic recipe edits. */
export const updateIngredient: typeof baseUpdateIngredient = Object.assign(
  (
    db: Parameters<typeof baseUpdateIngredient>[0],
    id: IngredientId,
    data: Parameters<typeof baseUpdateIngredient>[2],
    actor: Parameters<typeof baseUpdateIngredient>[3],
  ) =>
    runIngredientUpdateWithReceipt(
      db,
      id,
      actor,
      ingredientPatchTouchesDerived(data),
      (tx) => baseUpdateIngredient(tx, id, data, actor),
    ),
  {
    read: Object.assign(
      (
        fields: Parameters<typeof baseUpdateIngredient.read>[0],
        db: Parameters<typeof baseUpdateIngredient.read>[1],
        id: IngredientId,
        data: Parameters<typeof baseUpdateIngredient.read>[3],
        actor: Parameters<typeof baseUpdateIngredient.read>[4],
      ) =>
        runIngredientUpdateWithReceipt(
          db,
          id,
          actor,
          ingredientPatchTouchesDerived(data),
          (tx) => baseUpdateIngredient.read(fields, tx, id, data, actor),
        ),
      baseUpdateIngredient.read,
    ),
    withOutput: updateIngredientWithOutput,
  },
);

/**
 * One Ingredient write behind a caller's fence: the fence runs first in the
 * write's own transaction, or joins the caller's transaction when given one,
 * so a refused fence writes nothing.
 */
export const withFencedIngredientWrite = <T>(
  db: Database | DrizzleTransaction,
  beforeWrite: (tx: Database) => Promise<void>,
  write: (tx: Database) => Promise<T>,
): Promise<T> => {
  const run = async (tx: Database) => {
    await beforeWrite(tx);
    return write(tx);
  };
  return "rollback" in db
    ? run(databaseForTransaction(db))
    : withTransactionDatabase(db, run);
};

export const findOrCreateIngredient = async (
  db: Database | DrizzleTransaction,
  rawName: string,
  rawAliases?: string[],
) => {
  // Pipe-delimited cookbook table metadata (`Water | BAKER’S %: 85%`) is never
  // an ingredient name or alias.
  const name = wasm.normalize_ingredient_line(rawName) || rawName;
  const seen = new Set([name.trim().toLowerCase()]);
  const aliases: string[] = [];
  for (const rawAlias of rawAliases ?? []) {
    const alias = rawAlias.trim();
    const lower = alias.toLowerCase();
    if (
      seen.has(lower) ||
      isPipeTableMetadata(alias) ||
      !isSafeIngredientAlias(alias, name)
    )
      continue;
    seen.add(lower);
    aliases.push(alias);
  }

  const run = async (tx: Database) => {
    const findOrCreate = (lookupAliases: string[]) =>
      findOrCreateWithShortcode(tx, "ingredient", {
        where: buildIngredientWhere(name, lookupAliases),
        lock: true,
        values: () => ({ name, aliases }),
      });
    let { row: entry, created } = await findOrCreate(aliases);
    if (areIncompatibleIngredientForms(name, entry.name)) {
      ({ row: entry, created } = await findOrCreateWithShortcode(
        tx,
        "ingredient",
        {
          where: and(
            notDeleted(ingredient),
            sql`lower(${ingredient.name}) = lower(${name})`,
          ),
          lock: true,
          values: () => ({ name, aliases: [] }),
        },
      ));
    }
    if (created) return entry;
    let appended = false;
    for (const alias of aliases) {
      if (await appendIngredientAliasInTransaction(tx, entry.id, alias)) {
        appended = true;
      }
    }
    if (!appended) return entry;
    const [updated] = await unwrapDb(tx)
      .select()
      .from(ingredient)
      .where(eq(ingredient.id, entry.id));
    return updated ?? entry;
  };
  return "rollback" in db
    ? run(databaseForTransaction(db))
    : withTransactionDatabase(db, run);
};

/**
 * Append a distinct surface name to an existing ingredient's
 * `aliases` array ONLY when it does not duplicate the ingredient's own name or
 * aliases and does not collide (case-insensitively) with any other live
 * ingredient's name or aliases.
 */
export const appendIngredientAliasIfSafe = async (
  db: Database | DrizzleTransaction,
  ingredientId: IngredientId,
  alias: string,
): Promise<boolean> => {
  const trimmed = alias.trim();
  if (isPipeTableMetadata(trimmed) || !isSafeIngredientAlias(trimmed)) {
    return false;
  }
  const run = (tx: Database) =>
    appendIngredientAliasInTransaction(tx, ingredientId, trimmed);
  return "rollback" in db
    ? run(databaseForTransaction(db))
    : withTransactionDatabase(db, run);
};

const appendIngredientAliasInTransaction = async (
  db: Database,
  ingredientId: IngredientId,
  trimmed: string,
): Promise<boolean> => {
  const trimmedLower = trimmed.toLowerCase();

  const [target] = await unwrapDb(db)
    .select({
      id: ingredient.id,
      name: ingredient.name,
      aliases: ingredient.aliases,
    })
    .from(ingredient)
    .where(and(eq(ingredient.id, ingredientId), notDeleted(ingredient)))
    .for("update");

  if (!target) return false;
  if (areIncompatibleIngredientForms(trimmed, target.name)) return false;
  if (
    target.name.trim().toLowerCase() === trimmedLower ||
    target.aliases.some(
      (existing) => existing.trim().toLowerCase() === trimmedLower,
    )
  ) {
    return false;
  }

  const [collision] = await unwrapDb(db)
    .select({ id: ingredient.id })
    .from(ingredient)
    .where(and(buildIngredientWhere(trimmed), ne(ingredient.id, ingredientId)))
    .limit(1);

  if (collision) return false;

  await updateAndReturn(
    db,
    ingredient,
    { aliases: [...target.aliases, trimmed] },
    and(eq(ingredient.id, ingredientId), notDeleted(ingredient)),
  );
  return true;
};

interface UnlinkedProductCandidate {
  id: ProductShortcode;
  name: string;
  brandName: string | null;
}

/** One `UNION ALL` arm per ingredient; bounds the statement, not the input. */
const PRODUCT_CANDIDATE_MAX_INGREDIENTS = 100;

const candidateRowSchema = z.object({
  key: z.string(),
  shortcode: z.string(),
  name: z.string(),
  brandName: z.string().nullable(),
});

/**
 * Live Products with no ingredient link that read as each ingredient, ranked
 * by the command-search relevance and capped per ingredient, in one
 * statement. Advisory only: it proposes rows for a caller to link. Only the
 * first `PRODUCT_CANDIDATE_MAX_INGREDIENTS` ingredients are searched; the
 * rest map to nothing. Eligibility ANDs every name token, so an ingredient's
 * (short, generic) name must appear within the product's name.
 */
export const findUnlinkedProductCandidates = async (
  db: Database | DrizzleTransaction,
  ingredients: ReadonlyArray<{ id: IngredientShortcode; name: string }>,
): Promise<Map<IngredientShortcode, UnlinkedProductCandidate[]>> => {
  // Two requested names can resolve to one ingredient; search it once.
  const distinct = [
    ...new Map(ingredients.map((entry) => [entry.id, entry])).values(),
  ];
  const arms = distinct
    .slice(0, PRODUCT_CANDIDATE_MAX_INGREDIENTS)
    .flatMap(({ id, name }) => {
      const eligible = lexicalEligibility("product", product.id, name);
      // A blank name matches nothing rather than everything.
      if (!eligible) return [];
      return [
        sql`(
          SELECT ${id}::text AS "key", ${product.shortcode} AS "shortcode", ${product.name} AS "name", ${productBrandNameSql(product.brandId)} AS "brandName",
            row_number() OVER (ORDER BY ${lexicalRelevance("product", product.id, name)} ASC, ${product.name} ASC, ${product.shortcode} ASC) AS "rank"
          FROM ${product}
          WHERE ${and(notDeleted(product), isNull(product.ingredientId), eligible)}
          ORDER BY "rank"
          LIMIT ${PRODUCT_CANDIDATES_PER_INGREDIENT}
        )`,
      ];
    });
  const byIngredient = new Map<
    IngredientShortcode,
    UnlinkedProductCandidate[]
  >();
  if (arms.length === 0) return byIngredient;
  const result = await unwrapDb(db).execute(
    sql`SELECT * FROM (${sql.join(arms, sql` UNION ALL `)}) candidates ORDER BY "key", "rank"`,
    "objects",
  );
  for (const row of z.array(candidateRowSchema).parse(result)) {
    const key = parseShortcodeFor("ingredient", row.key);
    byIngredient.set(key, [
      ...(byIngredient.get(key) ?? []),
      {
        id: parseShortcodeFor("product", row.shortcode),
        name: row.name,
        brandName: row.brandName,
      },
    ]);
  }
  return byIngredient;
};
