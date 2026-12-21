import { createRequire } from "node:module";
import logosIcons from "@iconify-json/logos/icons.json" with { type: "json" };
import simpleIcons from "@iconify-json/simple-icons/icons.json" with { type: "json" };
import { getIconData, iconToSVG } from "@iconify/utils";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import {
  ICONS,
  type CrossPlatformIconName,
  type IconName,
  type IconSpec,
} from "@cubby/schemas/values/icons";
import { recordEmojiInput } from "@cubby/schemas/emoji";
import { generatedHeader } from "./artifacts.ts";
import type { EntityArtifacts } from "./entities/declarations.ts";

type IconifySet = Parameters<typeof getIconData>[0];

/**
 * Installed Iconify JSON sets compiled at codegen time into standalone React
 * JSX leaf modules (`apps/web/src/ui/icons/<kebab-name>.gen.tsx`).
 */
const ICONIFY_SETS: Record<"simple-icons" | "logos", IconifySet> = {
  "simple-icons": simpleIcons,
  logos: logosIcons,
};

/** Converts hyphenated SVG presentation attributes in Iconify bodies to React JSX props. */
const iconifyBodyToJsx = (body: string): string =>
  body
    .replaceAll(/\bclass=/gu, "className=")
    .replaceAll(/\bxlink:href=/gu, "xlinkHref=")
    .replaceAll(/\b([a-z]+(?:-[a-z]+)+)=/gu, (match, attr: string) =>
      attr.startsWith("aria-") || attr.startsWith("data-")
        ? match
        : `${attr.replaceAll(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase())}=`,
    );

function resolveIconifySpec(spec: string) {
  const colon = spec.indexOf(":");
  if (colon <= 0 || colon === spec.length - 1)
    throw new Error(`invalid Iconify id ${JSON.stringify(spec)}`);
  const prefix = spec.slice(0, colon);
  const id = spec.slice(colon + 1);
  if (!(prefix in ICONIFY_SETS))
    throw new Error(
      `unknown Iconify set ${JSON.stringify(prefix)} (installed: ${Object.keys(ICONIFY_SETS).join(", ")})`,
    );
  const data = getIconData(
    ICONIFY_SETS[prefix as keyof typeof ICONIFY_SETS],
    id,
  );
  if (!data)
    throw new Error(`Iconify set ${prefix} has no icon ${JSON.stringify(id)}`);
  const svg = iconToSVG(data);
  return { viewBox: svg.attributes.viewBox, body: iconifyBodyToJsx(svg.body) };
}

/**
 * Renders `packages/schemas/src/values/icons.ts` into one module per web glyph
 * (`apps/web/src/ui/icons/<kebab-name>.gen.ts`) and the Swift `CubbyIcon`
 * enum. One module per icon keeps Phosphor's per-icon chunking: a barrel
 * would pull every glyph into each importer's dev graph.
 */

const WEB_ICON_DIRECTORY = "apps/web/src/ui/icons";
const SWIFT_ICON_PATH =
  "apps/apple/CubbyKit/Sources/CubbyKit/Generated/CubbyIcon.swift";

const entries = Object.entries(ICONS) as [IconName, IconSpec][];

/** `cashFlow` → `cash-flow`: the module file name. */
const iconModuleName = (name: string): string =>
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
 * An entity's emoji text fallback from its registry entry. Compilation
 * throws unless it is exactly one emoji grapheme with no padding.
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
      `packages/schemas/src/values/icons.ts: entity ${entityKey} needs one emoji on ${name} (found ${JSON.stringify(emoji)})`,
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
    if (spec.iconify !== undefined) {
      try {
        resolveIconifySpec(spec.iconify);
      } catch (error) {
        problems.push(
          `${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const target of sameGlyphTargets(spec))
      if (!(target in ICONS))
        problems.push(`${name}: sameGlyphAs names unknown icon ${target}`);
  }
  for (const platform of ["phosphor", "iconify", "sfSymbol"] as const) {
    const groups = new Map<string, IconName[]>();
    for (const [name, spec] of entries) {
      const glyph =
        platform in spec
          ? (spec as Record<string, string | undefined>)[platform]
          : undefined;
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
  }
  if (problems.length > 0)
    throw new Error(
      `packages/schemas/src/values/icons.ts:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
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
    "iconify" in spec && spec.iconify !== undefined
      ? `Iconify ${spec.iconify}`
      : undefined,
    spec.sfSymbol === undefined ? undefined : `SF ${spec.sfSymbol}`,
  ]
    .filter(Boolean)
    .join(" · ");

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
/// (\`packages/schemas/src/values/icons.ts\`). Draw one with \`Image(_ icon:)\` or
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

export const renderIconArtifacts = (): EntityArtifacts[] => {
  validateIconRegistry();
  // Emit the registry deterministically. TypeScript checks each import, and
  // only modules the app actually imports reach the browser bundle.
  const web: EntityArtifacts[] = [];
  for (const [name, spec] of entries) {
    const module = iconModuleName(name);
    if (spec.phosphor !== undefined) {
      web.push({
        relativePath: `${WEB_ICON_DIRECTORY}/${module}.gen.ts`,
        source:
          generatedHeader +
          `import { ${spec.phosphor}Icon as Glyph } from "${phosphorModule(spec.phosphor)}";\n` +
          `import type { Icon } from "~/ui/icon";\n\n` +
          `/** ${docComment(spec)} */\n` +
          `export const ${iconExportName(name)}: Icon = Glyph;\n`,
      });
      continue;
    }
    if (spec.iconify !== undefined) {
      const { viewBox, body } = resolveIconifySpec(spec.iconify);
      web.push({
        relativePath: `${WEB_ICON_DIRECTORY}/${module}.gen.tsx`,
        source:
          generatedHeader +
          `import type { Icon } from "~/ui/icon";\n\n` +
          `/** ${docComment(spec)} */\n` +
          `export const ${iconExportName(name)}: Icon = ({\n` +
          `  size = "1em",\n` +
          `  color = "currentColor",\n` +
          `  weight: _weight,\n` +
          `  mirrored,\n` +
          `  style,\n` +
          `  ...props\n` +
          `}) => (\n` +
          `  <svg\n` +
          `    xmlns="http://www.w3.org/2000/svg"\n` +
          `    viewBox=${JSON.stringify(viewBox)}\n` +
          `    width={size}\n` +
          `    height={size}\n` +
          `    fill={color}\n` +
          `    style={mirrored ? { transform: "scaleX(-1)", ...style } : style}\n` +
          `    {...props}\n` +
          `  >\n` +
          `    ${body}\n` +
          `  </svg>\n` +
          `);\n`,
      });
    }
  }
  return [...web, renderSwift()];
};
