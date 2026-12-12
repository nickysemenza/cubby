import { Many, getColumns, type TablesRelationalConfig } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

import { relationalSchema } from "~/server/db/schema";

import { relations } from "./relations";

/**
 * Guards the soft-delete rule stated at the top of `relations.ts`: a to-many
 * relation over a soft-deletable table must filter deleted rows — through its
 * generated relation-level `where`, or a nested `where` in the preset — or it
 * silently serves deleted rows.
 *
 * Not hypothetical. A missing filter on `ingredient.full.product` shipped (fixed
 * in #1008) and turned every ingredient update into a 500, because
 * `enrichProductRowsWithDataQuality` only holds entries for live products.
 * The `cubby/require-soft-delete-filter` oxlint rule cannot catch this
 * class — it scans EXISTS subqueries and is blind to Drizzle `with: {}`
 * configs — so the guard lives here, beside the presets it constrains.
 */

/**
 * Preset key -> the `schema` table it is spread onto in a `db.query.<x>` call.
 * `satisfies` keeps this exhaustive: adding an entity to `relations` without a
 * root table here is a compile error, not a silently unchecked preset.
 */
const ROOT_TABLE = {
  ingredient: "ingredient",
  product: "product",
  recipe: "recipe",
  location: "location",
  inventory: "inventoryEntry",
  task: "task",
  expense: "expense",
  meal: "meal",
} as const satisfies Record<keyof typeof relations, string>;

/**
 * Audited exceptions, keyed `<preset>.<relation path>`. The value is the reason
 * and is required — an allowlist entry without one is just a mute button.
 */
const ALLOWLIST: Record<string, string> = {};

/** The two fields of a Drizzle RQB config node this guard reads. */
type PresetNode =
  | true
  | { readonly where?: unknown; readonly with?: PresetBlock };
type PresetBlock = Readonly<Record<string, PresetNode>>;

const presets = relations as Readonly<
  Record<string, Readonly<Record<string, PresetNode>>>
>;

const config: TablesRelationalConfig = relationalSchema;

const withBlockOf = (node: PresetNode): PresetBlock | undefined =>
  node === true ? undefined : node.with;

const carriesWhere = (node: PresetNode): boolean =>
  node !== true && node.where !== undefined;

/** Generated to-many relations into soft-deletable tables filter at the relation. */
const relationFiltersDeleted = (relation: { where: unknown }): boolean =>
  typeof relation.where === "object" &&
  relation.where !== null &&
  "deletedAt" in relation.where;

/** Records every to-many soft-deletable relation reached that carries no `where`. */
const findUnfiltered = (
  tableTsName: string,
  block: PresetBlock,
  path: string,
  violations: string[],
  unresolved: string[],
) => {
  const table = config[tableTsName];
  if (!table) {
    unresolved.push(`${path} (no relational config for "${tableTsName}")`);
    return;
  }
  for (const [name, node] of Object.entries(block)) {
    const here = `${path}.${name}`;
    const relation = table.relations[name];
    if (!relation) {
      unresolved.push(`${here} (no such relation on "${tableTsName}")`);
      continue;
    }
    const target = relation.targetTableName;
    // Existing to-one relations keep their transform-owned liveness policy.
    // Liveness for those is filtered in
    // the transform layer instead — `mapRelation` in ./transform.ts.
    const softDeletable =
      getColumns(relation.targetTable).deletedAt !== undefined;
    if (
      relation instanceof Many &&
      softDeletable &&
      !carriesWhere(node) &&
      !relationFiltersDeleted(relation) &&
      ALLOWLIST[here] === undefined
    ) {
      // Name the table the fix needs, so the failure is directly actionable —
      // `images` alone is ambiguous across product/location/recipe image tables.
      violations.push(
        `${here} -> where: notDeleted(${target ?? relation.targetTableName})`,
      );
    }
    const nested = withBlockOf(node);
    if (!nested) continue;
    // Never skip quietly on a failed lookup — that is how this guard would go
    // vacuous without anyone noticing.
    if (target) {
      findUnfiltered(target, nested, here, violations, unresolved);
    } else {
      unresolved.push(
        `${here} (cannot resolve target table "${relation.targetTableName}")`,
      );
    }
  }
};

describe("relation presets", () => {
  const violations: string[] = [];
  const unresolved: string[] = [];
  for (const [entity, rootTable] of Object.entries(ROOT_TABLE)) {
    const entityPresets = presets[entity];
    if (!entityPresets) {
      unresolved.push(`${entity} (no presets found)`);
      continue;
    }
    for (const [presetName, preset] of Object.entries(entityPresets)) {
      const block = withBlockOf(preset);
      if (block) {
        findUnfiltered(
          rootTable,
          block,
          `${entity}.${presetName}`,
          violations,
          unresolved,
        );
      }
    }
  }

  it("filters soft-deleted rows on every to-many relation", () => {
    expect(violations).toEqual([]);
  });

  it("filters deleted rows at every to-many relation into a soft-deletable table", () => {
    // The generator's soft-delete roster must track the schema; a table whose
    // soft-delete column comes from a helper is easy to leave off it.
    const unfiltered = Object.entries(config).flatMap(([tableName, table]) =>
      Object.entries(table.relations).flatMap(([name, relation]) =>
        relation instanceof Many &&
        getColumns(relation.targetTable).deletedAt !== undefined &&
        !relationFiltersDeleted(relation)
          ? [`${tableName}.${name}`]
          : [],
      ),
    );
    expect(unfiltered).toEqual([]);
  });

  it("walks every relation the presets name", () => {
    expect(unresolved).toEqual([]);
  });

  it("keeps the allowlist free of entries that are no longer unfiltered", () => {
    // A stale entry hides the fact that the hole was already closed.
    expect(
      Object.keys(ALLOWLIST).filter(
        (key) => !violations.some((entry) => entry.startsWith(`${key} ->`)),
      ),
    ).toEqual([]);
  });
});
