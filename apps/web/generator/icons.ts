import logosIcons from "@iconify-json/logos/icons.json" with { type: "json" };
import phIcons from "@iconify-json/ph/icons.json" with { type: "json" };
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

/**
 * Renders `packages/schemas/src/values/icons.ts` into one standalone JSX leaf
 * module per web glyph (`apps/web/src/ui/icons/<kebab-name>.gen.tsx`, compiled
 * from Iconify JSON sets at build time with zero runtime icon dependency) and
 * the Swift `CubbyIcon` enum.
 */

const WEB_ICON_DIRECTORY = "apps/web/src/ui/icons";
const SWIFT_ICON_PATH =
  "apps/apple/CubbyKit/Sources/CubbyKit/Generated/CubbyIcon.swift";

const entries = Object.entries(ICONS) as [IconName, IconSpec][];

type IconifySet = Parameters<typeof getIconData>[0];

/** Installed Iconify JSON sets compiled at codegen time into `.gen.tsx` modules. */
const ICONIFY_SETS: Record<"ph" | "simple-icons" | "logos", IconifySet> = {
  ph: phIcons,
  "simple-icons": simpleIcons,
  logos: logosIcons,
};

/** `cashFlow` → `cash-flow`: the module file name. */
const iconModuleName = (name: string): string =>
  name.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

/** `cashFlow` → `~/ui/icons/cash-flow.gen`: the web import specifier. */
export const iconImportPath = (name: string): string =>
  `~/ui/icons/${iconModuleName(name)}.gen`;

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

/** `ArrowUUpLeft` → `arrow-u-up-left`: Phosphor PascalCase to `@iconify-json/ph` slug. */
const phosphorSlug = (glyph: string): string =>
  glyph
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replaceAll(/([A-Z])([A-Z][a-z])/gu, "$1-$2")
    .toLowerCase();

function resolveIconifyIcon(prefix: keyof typeof ICONIFY_SETS, id: string) {
  const data = getIconData(ICONIFY_SETS[prefix], id);
  if (!data)
    throw new Error(`Iconify set ${prefix} has no icon ${JSON.stringify(id)}`);
  const svg = iconToSVG(data);
  return { viewBox: svg.attributes.viewBox, body: iconifyBodyToJsx(svg.body) };
}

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
  return resolveIconifyIcon(prefix as keyof typeof ICONIFY_SETS, id);
}

function resolvePhosphorWeights(glyph: string) {
  const slug = phosphorSlug(glyph);
  const regular = resolveIconifyIcon("ph", slug);
  const bold = resolveIconifyIcon("ph", `${slug}-bold`);
  const fill = resolveIconifyIcon("ph", `${slug}-fill`);
  return {
    viewBox: regular.viewBox,
    regular: regular.body,
    bold: bold.body,
    fill: fill.body,
  };
}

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
          resolvePhosphorWeights(spec.phosphor);
        } catch (error) {
          problems.push(
            `${name}: ${error instanceof Error ? error.message : String(error)}`,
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

/** Throws unless `name` is a registry icon Apple can draw (a native-only surface). */
export const assertAppleIcon = (name: string, where: string): void => {
  const spec: IconSpec | undefined = (ICONS as Record<string, IconSpec>)[name];
  if (spec === undefined)
    throw new Error(`${where}: unknown icon ${JSON.stringify(name)}`);
  if (spec.sfSymbol === undefined)
    throw new Error(`${where}: icon ${name} has no sfSymbol`);
};

const docComment = (spec: IconSpec) =>
  [
    spec.phosphor === undefined ? undefined : `Phosphor ${spec.phosphor}`,
    spec.iconify === undefined ? undefined : `Iconify ${spec.iconify}`,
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
      const weights = resolvePhosphorWeights(spec.phosphor);
      web.push({
        relativePath: `${WEB_ICON_DIRECTORY}/${module}.gen.tsx`,
        source:
          generatedHeader +
          `import { iconSvgProps, type Icon } from "~/ui/icon";\n\n` +
          `/** ${docComment(spec)} */\n` +
          `export const ${iconExportName(name)}: Icon = ({\n` +
          `  weight = "regular",\n` +
          `  ...props\n` +
          `}) => (\n` +
          `  <svg {...iconSvgProps(${JSON.stringify(weights.viewBox)}, props)}>\n` +
          `    {weight === "bold" ? (\n` +
          `      <>${weights.bold}</>\n` +
          `    ) : weight === "fill" ? (\n` +
          `      <>${weights.fill}</>\n` +
          `    ) : (\n` +
          `      <>${weights.regular}</>\n` +
          `    )}\n` +
          `  </svg>\n` +
          `);\n`,
      });
      continue;
    }
    if (spec.iconify !== undefined) {
      const { viewBox, body } = resolveIconifySpec(spec.iconify);
      web.push({
        relativePath: `${WEB_ICON_DIRECTORY}/${module}.gen.tsx`,
        source:
          generatedHeader +
          `import { iconSvgProps, type Icon } from "~/ui/icon";\n\n` +
          `/** ${docComment(spec)} */\n` +
          `export const ${iconExportName(name)}: Icon = ({\n` +
          `  weight: _weight,\n` +
          `  ...props\n` +
          `}) => (\n` +
          `  <svg {...iconSvgProps(${JSON.stringify(viewBox)}, props)}>\n` +
          `    ${body}\n` +
          `  </svg>\n` +
          `);\n`,
      });
    }
  }
  return [...web, renderSwift()];
};
