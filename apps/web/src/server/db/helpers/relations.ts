import { type AnyColumn, asc, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { storedSortNumberSql } from "~/server/db/computed/derived-value-sql";
/**
 * Predefined relation loaders for common query patterns.
 * Reduces verbosity when fetching entities with their related data.
 *
 * Usage: spread into query options
 * Example: db.query.meal.findFirst({ where: ..., ...relations.meal.full })
 *
 * SOFT DELETE: generated to-many relations into soft-deletable tables carry a
 * relation-level `deletedAt IS NULL` filter (see the entity table generator), so
 * nested to-many reads here never repeat it. Add a nested `RAW` filter only for
 * other conditions (role, kind). To-one relations still resolve deleted parents;
 * readers project `deletedAt` and decide how to present them.
 */
// These are top-level const initializations, so an import cycle here is a TDZ
// crash at startup.
import { stockOnly } from "~/server/db/computed/inventory-placement";
import { locationAiDescriptionExtras } from "~/server/db/computed/location-ai-description";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import {
  categoryDecisionSql,
  categorySummarySql,
} from "~/server/db/computed/product-category-sql";
import { productClassificationEvidenceSql } from "~/server/db/computed/product-classification-evidence";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  entityAttachment,
  image,
  inventoryEntry,
  product,
} from "~/server/db/schema";

/**
 * An expense's parent `project` plus its optionally-linked `product`, same
 * `{ name, deletedAt }` projection — resolves `projectName` / `productName`.
 * Expense-only.
 *
 * Also walks `purchase → vendor`, which is what keeps `expenseOut` exposing
 * `vendor` and `orderId` after those stopped being columns on `Expense`: the
 * charge owns them now, so every read resolves them through this join (see
 * the expense read). Two extra `{name, deletedAt}`-shaped hops, both on indexed
 * FKs. `purchase.deletedAt` comes along so a soft-deleted Purchase reads as no
 * vendor rather than a live one, matching how `resolveLiveJoinName` treats every
 * other join here.
 */
const withProjectAndProductNameOnly = {
  with: {
    project: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    product: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    outing: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    purchase: {
      columns: {
        id: true,
        shortcode: true,
        orderId: true,
        displayLabel: true,
        date: true,
        vendorId: true,
        deletedAt: true,
      },
      with: {
        vendor: {
          columns: {
            name: true,
            shortcode: true,
            // Derives `expenseOut.orderUrl` — the link out to the vendor's own
            // order page — without a second query.
            orderUrlTemplate: true,
            deletedAt: true,
          },
          with: singularAttachmentImage("logo", {
            key: true,
            contentType: true,
            renderStatus: true,
            storageStatus: true,
            deletedAt: true,
          }),
        },
      },
    },
    attributions: {
      columns: {
        role: true,
        ledgerPartyId: true,
        weight: true,
        deletedAt: true,
      },
      with: { ledgerParty: { columns: { shortcode: true, deletedAt: true } } },
    },
    sourceClaims: {
      columns: {
        source: true,
        sourceKey: true,
        sourceKeyVersion: true,
        normalizedEvidence: true,
        targetAmountMinor: true,
        reconciliationDecision: true,
        reconciliationNote: true,
        createdAt: true,
        updatedAt: true,
        deletedAt: true,
      },
    },
  },
} as const;

/**
 * Display order for recipe sections and section ingredients: explicit
 * `sortOrder` first, then createdAt/id so legacy rows (null sortOrder —
 * created before the column existed) come back in a stable, if arbitrary,
 * order instead of plan-dependent heap order. createdAt alone can't break
 * ties: it's the transaction timestamp, identical across one save.
 */
const sectionOrder = (t: {
  sortOrder: AnyColumn;
  createdAt: AnyColumn;
  id: AnyColumn;
}) => [asc(t.sortOrder), asc(t.createdAt), asc(t.id)];

/**
 * A cookbook cover or vendor logo: the subject's one live attachment in that
 * role, with the Image columns the caller needs.
 */
function singularAttachmentImage<
  const Columns extends Partial<Record<keyof typeof image.$inferSelect, true>>,
>(role: "cover" | "logo", columns: Columns) {
  return {
    attachments: {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(entityAttachment.role, role)),
      },
      limit: 1,
      columns: { id: true },
      with: { image: { columns } },
    },
  } as const;
}

/**
 * A task's parent `project`, optional subject `product`, and own parent task,
 * each as the `{ name, deletedAt }` projection `resolveLiveJoinName`
 * (transform.ts) needs to derive the public relation names — without pulling
 * the rest of either row. Task-only (expense has no self-relation).
 */
const withProjectAndParentTaskNameOnly = {
  with: {
    project: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    subjectProduct: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    parentTask: {
      columns: { name: true, shortcode: true, deletedAt: true },
    },
    images: {
      orderBy: sectionOrder,
      with: {
        image: true,
      },
    },
  },
} as const;

/** Compact Product embeds need labels, without classification evidence or stock policy. */
const productIdentityProjection = {
  brandName: (table: PgTable) =>
    relationalSql(table, productBrandNameSql(product.brandId).as("brandName")),
  category: (table: PgTable) =>
    relationalSql(
      table,
      categorySummarySql(sql`${product.categoryId}`).as("category"),
    ),
};

const productCategoryProjection = {
  ...productIdentityProjection,
  brandCode: (table: PgTable) =>
    relationalSql(table, productBrandCodeSql(product.brandId).as("brandCode")),
  classificationEvidence: (table: PgTable) =>
    relationalSql(
      table,
      productClassificationEvidenceSql(sql`${product.id}`).as(
        "classificationEvidence",
      ),
    ),
  categoryStockTracking: (table: PgTable) =>
    relationalSql(
      table,
      categoryDecisionSql("stockTracked", sql`${product.categoryId}`).as(
        "categoryStockTracking",
      ),
    ),
};

/** A Location's identity SKU; canonical media is resolved separately. */
const locationIdentityProduct = {
  extras: {
    ...productIdentityProjection,
    effectivePrice: (table: PgTable) =>
      relationalSql(
        table,
        storedSortNumberSql(product.id, "price").as("effectivePrice"),
      ),
  },
} as const;

/**
 * What `dbRecipeToTopLevel` reads to decode a recipe's `source`: its
 * Cookbook's code and title.
 */
export const recipeSourceRelations = {
  cookbook: { columns: { shortcode: true, name: true } },
} as const;

/** A line's or option's target: a plain Ingredient or a sub-recipe. */
const recipeLineTargetRelations = {
  ingredient: true,
  subRecipe: {
    with: {
      ...recipeSourceRelations,
      defaultSubstituteIngredient: {
        columns: { shortcode: true, name: true },
      },
    },
  },
} as const;

const recipeSectionsRelation = {
  orderBy: sectionOrder,
  with: {
    ingredients: {
      orderBy: sectionOrder,
      with: {
        ...recipeLineTargetRelations,
        options: { orderBy: sectionOrder, with: recipeLineTargetRelations },
      },
    },
  },
} as const;

export const relations = {
  recipe: {
    full: {
      with: {
        sections: recipeSectionsRelation,
        images: {
          orderBy: sectionOrder,
          with: {
            image: true,
          },
        },
      },
    },
    // Lean variant for the recipe LIST: same nested ingredient graph as `full`
    // (the `subRecipe` join is load-bearing — it drives the "ingredient" vs
    // "recipe" discriminator in sectionIngredientToAPI), but
    // omits `images`, which the list table never renders. Keeps the wire
    // payload and one per-recipe lateral join off the hot list query.
    list: {
      with: {
        ...recipeSourceRelations,
        // Shortcode + name — the lineage pointer's link needs a real label to
        // show, not just a code (same reasoning as `cookbook` above, plus a name).
        forkedFrom: { columns: { shortcode: true, name: true } },
        defaultSubstituteIngredient: {
          columns: { shortcode: true, name: true },
        },
        sections: recipeSectionsRelation,
      },
    },
  },
  location: {
    list: {
      // `aiDescription` is computed from AiAnalysis, not stored on the row.
      extras: locationAiDescriptionExtras,
      with: {
        parent: true,
        product: locationIdentityProduct,
        children: {
          with: { product: locationIdentityProduct },
        },
        inventoryEntries: {
          // Browse/count surface, so `stockOnly()` per the rule in
          // `inventory/placement.ts`. Without it the cell listed installed
          // fixtures that the sort and both count filters
          // (`locationIdsMeetingInventoryMinimum`, `directItemCountMin/Max`)
          // exclude — "wire spools" rendered 49 chips and sorted as 25.
          //
          // The PRODUCT list's Locations cell is the deliberate opposite; see
          // the note in `product/crud.ts`. Same column helper, opposite correct
          // answer per direction.
          where: {
            RAW: (table: PgTable) => relationalSql(table, stockOnly()),
          },
          // Stored values ride the page's one relational read (ADR 0021).
          extras: {
            storedValuation: (table: PgTable) =>
              relationalSql(
                table,
                storedSortNumberSql(inventoryEntry.id, "valuation").as(
                  "storedValuation",
                ),
              ),
          },
          with: {
            // See the `inventory.list` note below: the embedded product's
            // barcode is derived from its primary `gtin` identifier row.
            product: {
              extras: {
                ...productIdentityProjection,
                effectivePrice: (table: PgTable) =>
                  relationalSql(
                    table,
                    storedSortNumberSql(product.id, "price").as(
                      "effectivePrice",
                    ),
                  ),
              },
              with: {
                externalIds: {},
              },
            },
          },
        },
        images: {
          // Association rows are soft-deletable independently of the Image, so
          // without this a detached image still renders a thumbnail — and would
          // disagree with `imagePresenceFilter`, which excludes it.
          orderBy: sectionOrder,
          with: {
            image: true,
          },
        },
      },
    },
    full: {
      extras: locationAiDescriptionExtras,
      with: {
        parent: true,
        product: locationIdentityProduct,
        children: {
          extras: locationAiDescriptionExtras,
          with: {
            // Children carry their identity SKU too — the Contents table shows
            // one row per child bin, and without this every product-linked
            // child renders an empty type with no name to fall back on.
            product: locationIdentityProduct,
            images: {
              orderBy: sectionOrder,
              with: {
                image: true,
              },
            },
          },
        },
        // No `inventoryEntries` here: the detail payload's `inventoryItems`
        // come from `location/stock-items.ts` so they share one query with
        // `directItemCount`; the detail page's Contents table reads the
        // inventory list (which includes installed fixtures) on its own.
        images: {
          orderBy: sectionOrder,
          with: {
            image: true,
          },
        },
      },
    },
    withImages: {
      extras: locationAiDescriptionExtras,
      with: {
        product: locationIdentityProduct,
        images: {
          orderBy: sectionOrder,
          with: {
            image: true,
          },
        },
      },
    },
  },
  inventory: {
    list: {
      with: {
        // `externalIds` is loaded for the LIST too, not only for `full`: a
        // row's barcode is derived from its primary `gtin` identifier now, so
        // without it every inventory row would report itself barcode-less.
        product: {
          extras: productCategoryProjection,
          with: {
            externalIds: {},
          },
        },
        location: true,
      },
    },
    full: {
      with: {
        product: {
          extras: productCategoryProjection,
          with: {
            unitMappings: {},
            externalIds: {},
            images: {
              orderBy: sectionOrder,
              with: {
                image: true,
              },
            },
          },
        },
        location: {
          with: {
            product: locationIdentityProduct,
            images: {
              orderBy: sectionOrder,
              with: {
                image: true,
              },
            },
          },
        },
      },
    },
  },
  task: {
    /**
     * Task row + its parent project's and parent task's `{name, deletedAt}` —
     * see `withProjectAndParentTaskNameOnly`.
     */
    withProject: withProjectAndParentTaskNameOnly,
  },
  expense: {
    /**
     * Expense row + its parent project's and linked product's
     * `{name, deletedAt}` — see `withProjectAndProductNameOnly`.
     */
    withProject: withProjectAndProductNameOnly,
  },
  meal: {
    // A meal with its planned recipes (each joined to its recipe summary, incl.
    // the persisted `totals` used for the cost rollup). Occurrence columns are
    // all selected, so `decisions` / `decisionTotals` / `decisionTotalsComputedAt`
    // reach `mealRecipeFields`, which prefers decision-adjusted totals. The
    // generated to-many relation filters deleted occurrences. For the to-one
    // recipe, `mealRecipeFields` still checks `recipe.deletedAt`.
    full: {
      with: {
        recipes: {
          orderBy: sectionOrder,
          with: {
            // Only the fields mealRecipeFields reads — the full recipe body per planned recipe was pure over-fetch (the list shows name + scaled totals).
            recipe: {
              columns: {
                id: true,
                shortcode: true,
                name: true,
                servings: true,
                yield: true,
                totals: true,
                totalsComputedAt: true,
                totalsPublishedAt: true,
                // Read by mealRecipeFields: the LINK's deletedAt says the recipe was
                // unplanned, the RECIPE's says it no longer exists. Filtering
                // only the former kept a deleted recipe in the meal and summed
                // its stale totals into the rollup with pending:false.
                deletedAt: true,
              },
            },
          },
        },
        images: {
          orderBy: sectionOrder,
          with: {
            image: true,
          },
        },
      },
    },
  },
} as const;
