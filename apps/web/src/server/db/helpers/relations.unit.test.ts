import { Many, getColumns, type TablesRelationalConfig } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

import { relationalSchema } from "~/server/db/relations";

import { relations } from "./relations";

/**
 * Preset key -> the `schema` table it is spread onto in a `db.query.<x>` call.
 * `satisfies` keeps this exhaustive: adding an entity to `relations` without a
 * root table here is a compile error, not a silently unchecked preset.
 */
const ROOT_TABLE = {
  recipe: "recipe",
  location: "location",
  inventory: "inventoryEntry",
  task: "task",
  expense: "expense",
  meal: "meal",
} as const satisfies Record<keyof typeof relations, string>;

type PresetNode = true | { readonly with?: PresetBlock };
type PresetBlock = Readonly<Record<string, PresetNode>>;

const presets = relations as Readonly<
  Record<string, Readonly<Record<string, PresetNode>>>
>;

const config: TablesRelationalConfig = relationalSchema;

const withBlockOf = (node: PresetNode): PresetBlock | undefined =>
  node === true ? undefined : node.with;

/** Generated to-many relations into soft-deletable tables filter at the relation. */
const relationFiltersDeleted = (relation: { where: unknown }): boolean =>
  typeof relation.where === "object" &&
  relation.where !== null &&
  "deletedAt" in relation.where;

/** Check that each preset names real relations at every level. */
const checkPresetPaths = (
  tableTsName: string,
  block: PresetBlock,
  path: string,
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
    const nested = withBlockOf(node);
    if (!nested) continue;
    // Never skip quietly on a failed lookup — that is how this guard would go
    // vacuous without anyone noticing.
    if (target) {
      checkPresetPaths(target, nested, here, unresolved);
    } else {
      unresolved.push(
        `${here} (cannot resolve target table "${relation.targetTableName}")`,
      );
    }
  }
};

describe("relation presets", () => {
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
        checkPresetPaths(
          rootTable,
          block,
          `${entity}.${presetName}`,
          unresolved,
        );
      }
    }
  }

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
});
