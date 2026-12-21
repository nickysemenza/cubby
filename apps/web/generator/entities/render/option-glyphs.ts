import { rawSource } from "../../artifacts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { generatedHeader } from "../../artifacts.ts";
import {
  assertCrossPlatformIcon,
  iconExportName,
  phosphorGlyph,
  phosphorModule,
} from "../../icons.ts";
import {
  booleanCellOptions,
  expenseLineAutoOption,
} from "#web/src/ui/forms/select-options.ts";

/**
 * Option glyphs by icon name. Status glyphs load with the shell; the rest
 * load on first draw, each from its own Phosphor leaf so a roster never pulls
 * every glyph. Declarations own the inventory.
 */
export function renderOptionGlyphs(
  entities: readonly CompiledEntity[],
): EntityArtifacts[] {
  const eager = new Set<string>();
  const names = new Set<string>();
  const options = [
    ...entities.flatMap((entity) =>
      entity.fieldModel.fields.flatMap((field) =>
        [
          ...(field.control?.options ?? []),
          ...(field.display.valueOptions ?? []),
        ].map((option) => ({ option, where: `${entity.key}.${field.key}` })),
      ),
    ),
    ...[
      ...booleanCellOptions({ true: "Yes", false: "No" }),
      expenseLineAutoOption,
    ].map((option) => ({ option, where: "ui/forms/select-options.ts" })),
  ];
  for (const { option, where } of options) {
    if (!option.glyph) continue;
    const name = assertCrossPlatformIcon(
      option.glyph,
      `${where} option ${JSON.stringify(option.value)} glyph`,
    );
    names.add(name);
    if (option.role === "status") eager.add(name);
  }
  const sorted = [...names].sort();
  return [
    {
      relativePath: "apps/web/src/ui/domain/option-glyphs.gen.ts",
      source: rawSource(
        generatedHeader +
          'import type { Icon } from "~/ui/icon";\n' +
          [...eager].sort().map(importLeaf).join("") +
          `/** Every icon a declared option glyph names. */\n` +
          `export type OptionGlyphName = ${sorted.map((name) => JSON.stringify(name)).join(" | ") || "never"};\n` +
          `export const OPTION_GLYPH_NAMES: readonly OptionGlyphName[] = ${JSON.stringify(sorted)};\n` +
          `export const EAGER = new Map<OptionGlyphName, Icon>([${[...eager]
            .sort()
            .map((name) => `["${name}", ${iconExportName(name)}]`)
            .join(",")}]);\n` +
          `export const LAZY = new Map<OptionGlyphName, () => Promise<Icon>>([${sorted
            .filter((name) => !eager.has(name))
            .map(
              (name) =>
                `["${name}", () => import("${leaf(name)}").then((m) => m.${phosphorGlyph(name)}Icon)]`,
            )
            .join(",")}]);\n`,
      ),
    },
    ...SYNC_ICON_MAPS.map((map) => renderSyncIconMap(entities, map)),
  ];
}

const leaf = (name: string) => phosphorModule(phosphorGlyph(name));
const importLeaf = (name: string) =>
  `import { ${phosphorGlyph(name)}Icon as ${iconExportName(name)} } from "${leaf(name)}";\n`;

/**
 * The option rosters the web draws synchronously, as value → icon component
 * (a category mark, a location's form factor). Every other option glyph loads
 * through `option-glyphs.gen.ts`.
 */
const SYNC_ICON_MAPS = [
  {
    entity: "productCategory",
    field: "feature",
    exportName: "CATEGORY_ICONS",
    file: "category-icons.gen.ts",
    type: "ProductCategoryFeature",
    typeModule: "@cubby/schemas/product-category-fields",
  },
  {
    entity: "location",
    field: "type",
    exportName: "LOCATION_ICONS",
    file: "location-icons.gen.ts",
    type: "LocationType",
    typeModule: "@cubby/schemas/values/location-type-theme",
  },
  {
    entity: "meal",
    field: "mealType",
    exportName: "MEAL_TYPE_ICONS",
    file: "meal-type-icons.gen.ts",
    type: "MealType",
    typeModule: "@cubby/schemas/meal-classification",
  },
  {
    entity: "run",
    field: "purpose",
    exportName: "RUN_PURPOSE_ICONS",
    file: "run-purpose-icons.gen.ts",
    type: "RunPurpose",
    typeModule: "@cubby/schemas/run-fields",
  },
] as const;

/** `satisfies Record<…, Icon>` rejects a missing or extra value. */
function renderSyncIconMap(
  entities: readonly CompiledEntity[],
  map: (typeof SYNC_ICON_MAPS)[number],
): EntityArtifacts {
  const where = `${map.entity}.${map.field}`;
  const field = entities
    .find((entity) => entity.key === map.entity)
    ?.fieldModel.fields.find((candidate) => candidate.key === map.field);
  const glyphs = new Map<string, string>();
  for (const option of field?.control?.options ?? []) {
    const value = JSON.stringify(option.value);
    if (glyphs.has(option.value))
      throw new Error(`${where} option ${value}: duplicate option`);
    if (!option.glyph?.trim())
      throw new Error(`${where} option ${value}: declare a glyph`);
    glyphs.set(
      option.value,
      assertCrossPlatformIcon(option.glyph, `${where} option ${value} glyph`),
    );
  }
  const entries = [...glyphs].map(
    ([value, name]) =>
      `  ${/^[a-z]+$/u.test(value) ? value : JSON.stringify(value)}: ${iconExportName(name)},`,
  );
  return {
    relativePath: `apps/web/src/entity/generated/${map.file}`,
    source: rawSource(
      generatedHeader +
        `import type { ${map.type} } from "${map.typeModule}";\n` +
        'import type { Icon } from "~/ui/icon";\n' +
        [...new Set(glyphs.values())].sort().map(importLeaf).join("") +
        `\n/** ${where} option glyphs, by value. */\n` +
        `export const ${map.exportName} = {\n${entries.join("\n")}\n} satisfies Record<${map.type}, Icon>;\n`,
    ),
  };
}
