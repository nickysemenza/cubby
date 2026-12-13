import { rawSource } from "../../artifacts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { generatedHeader } from "../../artifacts.ts";
import {
  assertCrossPlatformIcon,
  iconExportName,
  iconModuleName,
  phosphorGlyph,
  phosphorModule,
} from "../../icons.ts";
import type { CrossPlatformIconName } from "@cubby/shared/icons";
import { locationTypeValues } from "@cubby/shared/location-type-theme";
import { productCategoryFeatureValues } from "@cubby/schemas/product-category-fields";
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
): EntityArtifacts {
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
  const leaf = (name: string) => phosphorModule(phosphorGlyph(name));
  return {
    relativePath: "apps/web/src/ui/domain/option-glyphs.gen.ts",
    source: rawSource(
      generatedHeader +
        'import type { Icon } from "~/ui/icon";\n' +
        [...eager]
          .sort()
          .map(
            (name) =>
              `import { ${phosphorGlyph(name)}Icon as ${iconExportName(name)} } from "${leaf(name)}";`,
          )
          .join("\n") +
        `\n/** Every icon a declared option glyph names. */\n` +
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
  };
}

/**
 * The option rosters the web draws synchronously, as value → icon component
 * (a category mark, a location's form factor). Only these two: every other
 * option glyph loads through `option-glyphs.gen.ts`.
 */
const SYNC_ICON_MAPS = [
  {
    entity: "productCategory",
    field: "feature",
    exportName: "CATEGORY_ICONS",
    file: "category-icons.gen.ts",
    type: "ProductCategoryFeature",
    typeModule: "@cubby/schemas/product-category-fields",
    values: productCategoryFeatureValues,
  },
  {
    entity: "location",
    field: "type",
    exportName: "LOCATION_ICONS",
    file: "location-icons.gen.ts",
    type: "LocationType",
    typeModule: "@cubby/shared",
    values: locationTypeValues,
  },
] as const;

export type OptionIconMap = (typeof SYNC_ICON_MAPS)[number] & {
  glyphs: ReadonlyMap<string, CrossPlatformIconName>;
};

/**
 * Reads each map's glyphs from its compiled enum field's options, the same
 * source `recordGlyph` compiles from. Fails on a missing, extra, duplicate or
 * glyph-less value, and on a glyph either platform cannot draw.
 */
export function collectOptionIconMaps(
  entities: readonly CompiledEntity[],
): OptionIconMap[] {
  return SYNC_ICON_MAPS.map((map) => {
    const where = `${map.entity}.${map.field}`;
    const fields = entities
      .filter((entity) => entity.key === map.entity)
      .flatMap((entity) =>
        entity.fieldModel.fields.filter((field) => field.key === map.field),
      );
    const [field] = fields;
    if (fields.length !== 1 || field === undefined || field.kind !== "enum")
      throw new Error(`${where}: expected exactly one enum field`);
    const expected = new Set<string>(map.values);
    const glyphs = new Map<string, CrossPlatformIconName>();
    for (const option of field.control?.options ?? []) {
      const value = JSON.stringify(option.value);
      if (glyphs.has(option.value))
        throw new Error(`${where} option ${value}: duplicate option`);
      if (!expected.has(option.value))
        throw new Error(`${where} option ${value}: not a ${map.type} value`);
      if (!option.glyph?.trim())
        throw new Error(`${where} option ${value}: declare a glyph`);
      glyphs.set(
        option.value,
        assertCrossPlatformIcon(option.glyph, `${where} option ${value} glyph`),
      );
    }
    const missing = map.values.filter((value) => !glyphs.has(value));
    if (missing.length > 0)
      throw new Error(`${where}: no option for ${missing.join(", ")}`);
    return { ...map, glyphs };
  });
}

/** Every icon the maps import, for `renderIconArtifacts`. */
export const optionIconMapNames = (
  maps: readonly OptionIconMap[],
): Set<string> => new Set(maps.flatMap((map) => [...map.glyphs.values()]));

export function renderOptionIconMaps(
  maps: readonly OptionIconMap[],
): EntityArtifacts[] {
  return maps.map((map) => {
    const names = [...new Set(map.glyphs.values())].sort();
    const entries = map.values.map(
      (value) =>
        `  ${/^[a-z]+$/u.test(value) ? value : JSON.stringify(value)}: ${iconExportName(map.glyphs.get(value)!)},`,
    );
    return {
      relativePath: `apps/web/src/entity/generated/${map.file}`,
      source: rawSource(
        generatedHeader +
          `import type { ${map.type} } from "${map.typeModule}";\n` +
          'import type { Icon } from "~/ui/icon";\n' +
          names
            .map(
              (name) =>
                `import { ${iconExportName(name)} } from "~/ui/icons/${iconModuleName(name)}.gen";\n`,
            )
            .join("") +
          `\n/** ${map.entity}.${map.field} option glyphs, by value. */\n` +
          `export const ${map.exportName} = {\n${entries.join("\n")}\n} satisfies Record<${map.type}, Icon>;\n`,
      ),
    };
  });
}
