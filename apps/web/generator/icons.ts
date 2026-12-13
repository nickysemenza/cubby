import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { ENTITY_KEYS } from "@cubby/shared/entity-keys";
import {
  ICONS,
  type CrossPlatformIconName,
  type IconName,
  type IconSpec,
} from "@cubby/shared/icons";
import { recordEmojiInput } from "@cubby/schemas/emoji";
import { generatedHeader } from "./artifacts.ts";
import type { EntityArtifacts } from "./entities/declarations.ts";

/**
 * Renders `packages/shared/src/icons.ts` into one web module per used icon
 * (`apps/web/src/ui/icons/<kebab-name>.gen.ts`) and the Swift `CubbyIcon`
 * enum. One module per icon keeps Phosphor's per-icon chunking: a barrel
 * would pull every glyph into each importer's dev graph.
 */

const WEB_ICON_DIRECTORY = "apps/web/src/ui/icons";
const SWIFT_ICON_PATH =
  "apps/apple/CubbyKit/Sources/CubbyKit/Generated/CubbyIcon.swift";

const entries = Object.entries(ICONS) as [IconName, IconSpec][];

/** `cashFlow` → `cash-flow`: the module file name. */
export const iconModuleName = (name: string): string =>
  name.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

/** `cashFlow` → `CashFlowIcon`: the module's export. */
export const iconExportName = (name: string): string =>
  `${name[0]?.toUpperCase()}${name.slice(1)}Icon`;

/** `usda-food` → `usdaFood`: the registry entry naming an entity's icon. */
export const entityIconName = (entityKey: string): string =>
  entityKey.replaceAll(/-([a-z])/gu, (_, letter: string) =>
    letter.toUpperCase(),
  );

/**
 * An entity's emoji text fallback from its registry entry. Throws unless it
 * is exactly one emoji grapheme (no padding), so compilation and registry
 * validation reject the same values.
 */
export const entityEmoji = (entityKey: string): string => {
  const name = entityIconName(entityKey);
  const emoji = (ICONS as Record<string, IconSpec>)[name]?.emoji;
  if (
    emoji === undefined ||
    emoji.trim() !== emoji ||
    !recordEmojiInput.unwrap().safeParse(emoji).success
  )
    throw new Error(
      `packages/shared/src/icons.ts: entity ${entityKey} needs one emoji on ${name} (found ${JSON.stringify(emoji)})`,
    );
  return emoji;
};

/** The Phosphor module path a web-capable name draws. */
export const phosphorModule = (glyph: string): string =>
  `@phosphor-icons/react/dist/csr/${glyph}`;

const GLYPH_VARIANT_TOKENS = new Set([
  "Simple",
  "Blank",
  "Six",
  "Fill",
  "Bold",
  "Circle",
  "Square",
]);

const sameGlyphTargets = (spec: IconSpec): readonly string[] =>
  spec.sameGlyphAs === undefined
    ? []
    : typeof spec.sameGlyphAs === "string"
      ? [spec.sameGlyphAs]
      : spec.sameGlyphAs;

/** Fails `pnpm generate` on any registry rule the type system cannot hold. */
const validateIconRegistry = (): void => {
  const problems: string[] = [];
  const require = createRequire(import.meta.url);
  for (const [name, spec] of entries) {
    const words = name.split(/(?=[A-Z])/u).slice(1);
    const variant = words.find((word) => GLYPH_VARIANT_TOKENS.has(word));
    if (variant)
      problems.push(
        `${name}: names a glyph variant ("${variant}"); name the meaning`,
      );
    if (spec.phosphor !== undefined) {
      if (!/^[A-Z][A-Za-z0-9]*$/u.test(spec.phosphor))
        problems.push(`${name}: invalid Phosphor name ${spec.phosphor}`);
      else
        try {
          require.resolve(phosphorModule(spec.phosphor));
        } catch {
          problems.push(
            `${name}: Phosphor has no ${spec.phosphor} (${phosphorModule(spec.phosphor)})`,
          );
        }
    }
    for (const target of sameGlyphTargets(spec))
      if (!(target in ICONS))
        problems.push(`${name}: sameGlyphAs names unknown icon ${target}`);
  }
  for (const platform of ["phosphor", "sfSymbol"] as const) {
    const groups = new Map<string, IconName[]>();
    for (const [name, spec] of entries) {
      const glyph = spec[platform];
      if (glyph !== undefined)
        groups.set(glyph, [...(groups.get(glyph) ?? []), name]);
    }
    for (const [glyph, names] of groups)
      for (const name of names.slice(1))
        if (
          !sameGlyphTargets(ICONS[name]).some(
            (target) => target !== name && names.includes(target as IconName),
          )
        )
          problems.push(
            `${name}: draws ${platform} ${glyph} like ${names.filter((other) => other !== name).join(", ")}; add sameGlyphAs naming one of them, or pick another glyph`,
          );
  }
  for (const key of ENTITY_KEYS) {
    const name = entityIconName(key);
    const spec: IconSpec | undefined = (ICONS as Record<string, IconSpec>)[
      name
    ];
    if (spec?.phosphor === undefined || spec.sfSymbol === undefined)
      problems.push(
        `entity ${key}: add a cross-platform icon named ${name} (phosphor and sfSymbol)`,
      );
    try {
      entityEmoji(key);
    } catch (error) {
      problems.push(
        String(error instanceof Error ? error.message : error).replace(
          /^packages\/shared\/src\/icons\.ts: /u,
          "",
        ),
      );
    }
  }
  if (problems.length > 0)
    throw new Error(
      `packages/shared/src/icons.ts:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
};

/** Fails when a schema glyph is missing from either platform. */
export const assertCrossPlatformIcon = (
  name: string,
  where: string,
): CrossPlatformIconName => {
  const spec: IconSpec | undefined = (ICONS as Record<string, IconSpec>)[name];
  if (spec === undefined)
    throw new Error(`${where}: unknown icon ${JSON.stringify(name)}`);
  if (spec.phosphor === undefined || spec.sfSymbol === undefined)
    throw new Error(
      `${where}: icon ${name} must have both phosphor and sfSymbol`,
    );
  // SAFETY: both glyphs were checked present above.
  return name as CrossPlatformIconName;
};

/** The Phosphor glyph a web-capable name draws. */
/** Throws unless `name` is a registry icon Apple can draw (a native-only surface). */
export const assertAppleIcon = (name: string, where: string): void => {
  const spec: IconSpec | undefined = (ICONS as Record<string, IconSpec>)[name];
  if (spec === undefined)
    throw new Error(`${where}: unknown icon ${JSON.stringify(name)}`);
  if (spec.sfSymbol === undefined)
    throw new Error(`${where}: icon ${name} has no sfSymbol`);
};

export const phosphorGlyph = (name: string): string => {
  const glyph = (ICONS as Record<string, IconSpec>)[name]?.phosphor;
  if (glyph === undefined) throw new Error(`Icon ${name} has no web glyph`);
  return glyph;
};

const docComment = (spec: IconSpec) =>
  [
    spec.phosphor === undefined ? undefined : `Phosphor ${spec.phosphor}`,
    spec.sfSymbol === undefined ? undefined : `SF ${spec.sfSymbol}`,
  ]
    .filter(Boolean)
    .join(" · ");

const SOURCE_ROOTS = ["apps/web/src", "apps/web/tooling"];
const ICON_IMPORT = /ui\/icons\/([a-z0-9-]+)\.gen["']/gu;

/** Icon module names the web source imports. */
const importedIconModules = async (root: string): Promise<Set<string>> => {
  const used = new Set<string>();
  for (const sourceRoot of SOURCE_ROOTS) {
    const files = await readdir(resolve(root, sourceRoot), {
      recursive: true,
    });
    await Promise.all(
      files
        .filter(
          (file) =>
            /\.(ts|tsx)$/u.test(file) &&
            !file.includes("node_modules") &&
            !file.endsWith(".gen.ts"),
        )
        .map(async (file) => {
          const source = await readFile(
            resolve(root, sourceRoot, file),
            "utf8",
          );
          if (!source.includes("ui/icons/")) return;
          for (const match of source.matchAll(ICON_IMPORT))
            used.add(match[1] as string);
        }),
    );
  }
  return used;
};

const swiftCase = (name: string) =>
  ["default", "repeat", "return", "switch", "case", "in", "is", "as"].includes(
    name,
  )
    ? `\`${name}\``
    : name;

const renderSwift = (): EntityArtifacts => {
  const apple = entries.filter(([, spec]) => spec.sfSymbol !== undefined);
  return {
    relativePath: SWIFT_ICON_PATH,
    source:
      generatedHeader +
      `// swift-format-ignore-file

/// Cubby's icon vocabulary on Apple platforms, named for meaning
/// (\`packages/shared/src/icons.ts\`). Draw one with \`Image(_ icon:)\` or
/// \`systemImage: icon.systemName\`. Depends on nothing, so app extensions that
/// do not link CubbyKit compile this file directly.
nonisolated public enum CubbyIcon: String, Codable, Sendable, CaseIterable {
${apple.map(([name, spec]) => `    /// ${docComment(spec)}\n    case ${swiftCase(name)}`).join("\n")}

    /// The SF Symbol this icon draws.
    public var systemName: String {
        switch self {
${apple.map(([name, spec]) => `        case .${swiftCase(name)}: ${JSON.stringify(spec.sfSymbol)}`).join("\n")}
        }
    }
}
`,
  };
};

/**
 * `generatedIconNames` are icons other artifacts of this same batch import
 * (the option icon maps). The scan skips `.gen.ts`, so they arrive here
 * instead of being read back from a previous run's output.
 */
export const renderIconArtifacts = async (
  root: string,
  generatedIconNames: Iterable<string> = [],
): Promise<EntityArtifacts[]> => {
  validateIconRegistry();
  const used = await importedIconModules(root);
  for (const name of generatedIconNames) used.add(iconModuleName(name));
  const byModule = new Map(
    entries.map(([name, spec]) => [
      iconModuleName(name),
      [name, spec] as const,
    ]),
  );
  const unknown = [...used].filter((module) => !byModule.has(module)).sort();
  if (unknown.length > 0)
    throw new Error(
      `Web source imports icon modules with no registry entry (packages/shared/src/icons.ts): ${unknown.join(", ")}`,
    );
  const web: EntityArtifacts[] = [];
  for (const module of [...used].sort()) {
    // SAFETY: unknown modules were rejected above.
    const [name, spec] = byModule.get(module)!;
    if (spec.phosphor === undefined)
      throw new Error(
        `Web source imports ~/ui/icons/${module}.gen, but icon ${name} has no phosphor glyph`,
      );
    web.push({
      relativePath: `${WEB_ICON_DIRECTORY}/${module}.gen.ts`,
      source:
        generatedHeader +
        `import { ${spec.phosphor}Icon as Glyph } from "${phosphorModule(spec.phosphor)}";\n` +
        `import type { Icon } from "~/ui/icon";\n\n` +
        `/** ${docComment(spec)} */\n` +
        `export const ${iconExportName(name)}: Icon = Glyph;\n`,
    });
  }
  return [...web, renderSwift()];
};
