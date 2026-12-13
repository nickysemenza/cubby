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
