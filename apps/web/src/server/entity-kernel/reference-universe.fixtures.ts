/**
 * A small real reference universe for kernel-wide integration matrices: one
 * seeded row of every kernel-creatable entity, in dependency order, with
 * every shortcode reference patched onto a real seeded row. Shared by the
 * list smoke matrix and the delete-policy matrix.
 */
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { buildKernelContext as buildScenarioKernelContext } from "tooling/scenarios/context";
import {
  seedEntity,
  TEST_HOME_SHORTCODE,
  TEST_USER_ID,
} from "tooling/test/test-setup";

import { mock } from "~/lib/test/mock-schema";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  financialAccount as financialAccountTable,
  planting as plantingTable,
} from "~/server/db/schema";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { ENTITY_KERNEL_BINDINGS } from "~/server/generated/entity-kernel-runtime.gen";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createImageFixture } from "~/server/testing/repo.fixtures";

export type JsonPath = Array<string | number>;

const SHORTCODE_PATTERN = /^[A-Z]{2,}-[A-Za-z0-9]+$/;
export const prefixOf = (code: string): string | undefined =>
  /^([A-Z]{2,}-)/.exec(code)?.[1];

/**
 * `mock()` walks an arbitrary Zod schema and its output shape is therefore
 * genuinely heterogeneous by construction — every declared filter/createInput
 * schema in the entity roster shapes it differently, so there is no single
 * concrete domain type to assign it ahead of time. This block is the one
 * generic reflection layer that walks and rebuilds that data (path
 * collection, in-place patching, and integer rounding); everywhere else in
 * this file works with concrete, named types.
 */

/** Walk any mock()-generated value, reporting every shortcode-shaped string. */
export function collectShortcodePaths(
  value: unknown,
  path: JsonPath,
  out: Array<{ path: JsonPath; code: string }>,
): void {
  if (typeof value === "string") {
    if (SHORTCODE_PATTERN.test(value)) out.push({ path, code: value });
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      collectShortcodePaths(item, [...path, index], out);
    return;
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    for (const [key, item] of Object.entries(value))
      collectShortcodePaths(item, [...path, key], out);
  }
}

export function setAtPath(
  target: Record<string, unknown>,
  path: JsonPath,
  value: unknown,
): void {
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = String(path[i]);
    const next = path[i + 1];
    const existing = cursor[key];
    if (existing === null || typeof existing !== "object")
      cursor[key] = typeof next === "number" ? [] : {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  const lastKey = path.at(-1);
  if (lastKey !== undefined) cursor[String(lastKey)] = value;
}

/**
 * Drizzle wraps the real Postgres error (e.g. `invalid reference to
 * FROM-clause entry for table "X"`) as `.cause` under a generic "Failed
 * query" message — surface both so a failure names the actual SQL problem.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : undefined;
  // Drizzle's own message embeds the full query text (hundreds of lines for
  // an inherited-column list); the Postgres cause is the one-line diagnosis.
  const summary =
    err.message.length > 200 ? `${err.message.slice(0, 200)}…` : err.message;
  return cause ? `${cause} (${summary})` : summary;
}

/**
 * Probe an entity's createInput once to discover which required fields are
 * shortcode references, and patch them onto REAL seeded shortcodes. `mock()`
 * always resolves a bare `.union()` to its first option and omits
 * `.optional()` fields deterministically (see mock-schema.ts's header), so
 * the set of keys this probe finds is stable across the later real call
 * `seedEntity` makes with these overrides layered on top of a fresh sample.
 */
function buildReferenceOverrides(
  entity: EntityKernelEntity,
  shortcodeByPrefix: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const schema = ENTITY_KERNEL_BINDINGS[entity].schemas.createInput;
  if (!schema) return {};
  let probe: unknown;
  try {
    probe = mock(schema, { seed: 909 });
  } catch {
    return {};
  }
  const overrides: Record<string, unknown> = {};
  const found: Array<{ path: JsonPath; code: string }> = [];
  collectShortcodePaths(probe, [], found);
  for (const { path, code } of found) {
    const prefix = prefixOf(code);
    const real = prefix ? shortcodeByPrefix.get(prefix) : undefined;
    if (real) setAtPath(overrides, path, real);
  }
  return overrides;
}

export interface ReferenceUniverse {
  shortcodeByPrefix: Map<string, string>;
}

/**
 * Coverage that must land after the whole dependency-ordered pipeline in
 * {@link seedReferenceUniverse} rather than interleaved with it: `seed()`'s
 * unseeded `mock()` calls draw from a shared, order-sensitive generator, so
 * inserting an extra call (or changing an existing one's override shape)
 * earlier in the sequence silently reshuffles every later entity's random
 * sample — including ones that happen to collide with a uniqueness
 * constraint. Each addition here either seeds last (nothing after it can be
 * perturbed) or writes directly to columns a schema-validated create already
 * produced, covering an edge the pipeline above cannot reach without
 * disturbing it.
 */
async function seedPostPipelineCoverage(
  db: Database,
  args: {
    seed: (
      entity: EntityKernelEntity,
      extraOverrides?: Record<string, unknown>,
    ) => Promise<{ id: string }>;
    record: (shortcode: string) => void;
    recipe: { id: string };
    ingredient: { id: string };
    storageLocation: { id: string };
    planting: { id: string };
    financialAccount: { id: string };
    vendor: { id: string };
  },
) {
  const {
    seed,
    record,
    recipe,
    ingredient,
    storageLocation,
    planting,
    financialAccount,
    vendor,
  } = args;

  // A second recipe forking the first covers the self-edge
  // `Recipe.forkedFromRecipeId` (the fork survives as the live target). An
  // explicit name avoids the name collision `mock()`'s deterministic default
  // sample produces for a second, unseeded call against the same schema. Its
  // lines use the first recipe as a sub-recipe, once as a line and once as an
  // option: a row holds exactly one target, so the two `subRecipeId` edges need
  // rows of their own.
  await seed("recipe", {
    forkedFromRecipeId: recipe.id,
    name: "Delete policy forked recipe",
    sections: [
      {
        instructions: [{ instruction: "Combine" }],
        ingredients: [
          {
            type: "recipe",
            recipeId: recipe.id,
            ingredientId: null,
            amounts: [{ value: 1, unit: "cup" }],
          },
          {
            type: "ingredient",
            ingredientId: ingredient.id,
            recipeId: null,
            amounts: [{ value: 1, unit: "cup" }],
            options: [{ type: "recipe", recipeId: recipe.id }],
          },
        ],
      },
    ],
  });

  // A location nested under `storageLocation` (itself non-root) covers the
  // self-edge `Location.parentId`: deleting a non-home location and observing
  // its own child location needs two non-home locations, not one.
  const nestedLocation = await seed("location", {
    parentId: storageLocation.id,
    type: "shelf",
    name: "Delete policy nested location",
  });
  // Re-point the already-seeded planting onto it directly (not through
  // another `seed()` call — see the note above): covers `Planting.locationId`
  // for a location delete, which the pipeline above leaves on the house root.
  const [plantingId, nestedLocationId] = await Promise.all([
    resolveOrThrow(db, "planting", planting.id),
    resolveOrThrow(db, "location", nestedLocation.id),
  ]);
  await getDb(db)
    .update(plantingTable)
    .set({ locationId: nestedLocationId })
    .where(eq(plantingTable.id, plantingId));
  record(nestedLocation.id);

  // A stored-value identity lets `providerVendorId` name a real vendor,
  // covering `FinancialAccount.providerVendorId`'s vendor-delete disposition
  // — set directly on the row a schema-validated create already produced,
  // rather than through the create schema (see the note above).
  const [financialAccountId, vendorId] = await Promise.all([
    resolveOrThrow(db, "financialAccount", financialAccount.id),
    resolveOrThrow(db, "vendor", vendor.id),
  ]);
  await getDb(db)
    .update(financialAccountTable)
    .set({
      identity: { kind: "stored_value" },
      providerVendorId: vendorId,
    })
    .where(eq(financialAccountTable.id, financialAccountId));
}

/**
 * Seed one row of every kernel-creatable entity, in dependency order, so
 * every declared filter/sort has a real shortcode to resolve against.
 * Explicit overrides beyond the generic reference-patching above are only
 * the links the known bug instances specifically exercise (expense.trade,
 * gardenEntry -> planting) or that a create schema leaves optional and would
 * otherwise omit (task/planting/inventory/gardenEntry location and product
 * links) — everything else is discovered generically from each entity's own
 * createInput shape.
 */
export async function seedReferenceUniverse(
  db: Database,
): Promise<ReferenceUniverse> {
  const shortcodeByPrefix = new Map<string, string>([
    ["LOC-", TEST_HOME_SHORTCODE],
  ]);

  const record = (shortcode: string) => {
    const prefix = prefixOf(shortcode);
    if (prefix) shortcodeByPrefix.set(prefix, shortcode);
  };

  const seed = async <E extends EntityKernelEntity>(
    entity: E,
    extraOverrides: Record<string, unknown> = {},
  ) => {
    const overrides = {
      ...buildReferenceOverrides(entity, shortcodeByPrefix),
      ...extraOverrides,
    };
    const created = await seedEntity(db, entity, overrides as never);
    record(created.id);
    return created;
  };

  await seed("product");
  const project = await seed("project");
  const vendor = await seed("vendor");
  await seed("price", {
    ...(vendor && { vendorId: vendor.id }),
    seenOn: "2024-01-15",
    price: 12.5,
    amount: { value: 1, unit: "each" },
  });
  await seed("spendingCategory", { parentId: null });
  const ingredient = await seed("ingredient");
  // Before planting: a planting's required plantId resolves through it.
  await seed("plant");
  const purchase = await seed("purchase");

  await seed("expense", {
    trade: "drywall",
    date: "2024-01-15",
    projectId: project.id,
    purchaseId: purchase.id,
  });

  await seed("task", {
    trade: "drywall",
    projectId: project.id,
  });

  const planting = await seed("planting", { locationId: TEST_HOME_SHORTCODE });
  await seed("gardenEntry", {
    plantingIds: [planting.id],
    locationId: TEST_HOME_SHORTCODE,
  });

  // Inventory cannot sit directly on the house-type root — give it a real
  // storage location underneath Home.
  const storageLocation = await seed("location", {
    parentId: TEST_HOME_SHORTCODE,
    type: "shelf",
  });
  await seed("inventory", {
    locationId: storageLocation.id,
  });

  // The delete-policy matrix needs a RecipeSectionIngredient row to exercise the
  // ingredient -> recipe-line edge; the factory's default recipe has no sections.
  const recipe = await seed("recipe", {
    sections: [
      {
        instructions: [{ instruction: "Mix" }],
        ingredients: [
          {
            type: "ingredient",
            ingredientId: ingredient.id,
            recipeId: null,
            amounts: [{ value: 1, unit: "cup" }],
          },
        ],
      },
    ],
  });
  await seed("meal");
  // Financial and vendor accounts may map only to member/household parties; a
  // random sample can draw "guest", which their creates reject.
  const ledgerPartyA = await seed("ledgerParty", { kind: "member" });
  const ledgerPartyB = await seed("ledgerParty", { kind: "member" });

  const financialAccount = await seed("financialAccount", {
    ledgerPartyId: ledgerPartyA.id,
  });

  // Pin a kind whose sign accepts the mock amount and a status that needs no
  // posted date. Generic samples can violate these cross-field constraints.
  await seed("financialTransaction", {
    kind: "adjustment",
    status: "pending",
    accountId: financialAccount.id,
  });

  await seed("productCategory");
  await seed("vendorAccount");

  await seed("ledgerTransfer", {
    fromPartyId: ledgerPartyA.id,
    toPartyId: ledgerPartyB.id,
  });

  // `image` has no kernel create; insert it directly.
  const image = await createImageFixture(db, "list-smoke");
  record(image.shortcode);
  const seededDevice = await seed("device");
  await seed("deviceInstall", {
    deviceId: seededDevice.id,
    installationId: "reference-universe-install",
  });

  await seedPostPipelineCoverage(db, {
    seed,
    record,
    recipe,
    ingredient,
    storageLocation,
    planting,
    financialAccount,
    vendor,
  });

  return { shortcodeByPrefix };
}

export function buildKernelContext(db: Database) {
  return buildScenarioKernelContext(db, testUserId(TEST_USER_ID));
}
