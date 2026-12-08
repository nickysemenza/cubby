import tokens from "../packages/design-tokens/tokens.json" with { type: "json" };
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Ink (`interaction`) is the primary-control accent; `link` is the shared
// link/interaction blue that web `--link` and native `Interaction` both use.
const assetRoles = {
  AccentColor: "interaction",
  Interaction: "link",
  Signal: "signal",
  ActionCreate: "action-create",
  ActionCreateSurface: "action-create-surface",
  ActionChange: "action-change",
  ActionChangeSurface: "action-change-surface",
  Canvas: "canvas",
  Surface: "surface",
  Inset: "inset",
  Hairline: "hairline",
  Positive: "positive",
  Warning: "warning",
  Destructive: "destructive",
  Slate: "slate",
  PositiveSurface: "positive-surface",
  WarningSurface: "warning-surface",
  DestructiveSurface: "destructive-surface",
  Info: "info",
  InfoSurface: "info-surface",
  NeutralStatus: "neutral-status",
  DomainPlan: "domain-plan",
  DomainCook: "domain-cook",
  DomainPantry: "domain-pantry",
  DomainGarden: "domain-garden",
  DomainHouse: "domain-house",
  DomainPurchases: "domain-purchases",
  DomainFinance: "domain-finance",
  Category1: "category-1",
  Category2: "category-2",
  Category3: "category-3",
  Category4: "category-4",
  Category5: "category-5",
  Category6: "category-6",
  Category7: "category-7",
  Category8: "category-8",
  WorkNeedsInk: "work-needs-ink",
  WorkRunning: "work-running",
  WorkDone: "work-done",
  WorkFailed: "work-failed",
  WorkStalled: "work-stalled",
  WorkStalledMark: "work-stalled-mark",
  WorkQueued: "work-queued",
  WorkPaused: "work-paused",
  WorkProgressDone: "work-progress-done",
} as const;

type ColorRole = typeof tokens.colors.signal;

export function renderBrandCss(
  roles: Record<string, ColorRole>,
  aliases: Record<string, string>,
  values: Record<string, string>,
) {
  const lines = [
    "/* Generated from tokens.json. Edit the source and run pnpm generate. */",
    ":root {",
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.light.toLowerCase()};`,
    ),
    ...Object.entries(aliases).map(
      ([name, target]) => `  --brand-${name}: var(--brand-${target});`,
    ),
    ...Object.entries(values).map(([name, value]) => {
      const declaration = `  --brand-${name}: ${value};`;
      return declaration.length > 80
        ? `  --brand-${name}:\n${wrapList(`${value};`)}`
        : declaration;
    }),
    "  --positive: var(--brand-positive);",
    "  --warning: var(--brand-warning);",
    "  --warning-ink: var(--brand-warning-ink);",
    "  --destructive: var(--brand-destructive);",
    "  --slate: var(--brand-slate);",
    "  --positive-surface: var(--brand-positive-surface);",
    "  --warning-surface: var(--brand-warning-surface);",
    "  --destructive-surface: var(--brand-destructive-surface);",
    "  --info: var(--brand-info);",
    "  --info-surface: var(--brand-info-surface);",
    "  --neutral-status: var(--brand-neutral-status);",
    ...Array.from(
      { length: 8 },
      (_, index) =>
        `  --category-${index + 1}: var(--brand-category-${index + 1});`,
    ),
    "  --brand-elevation-popover: 0 12px 32px rgb(27 33 27 / 0.14);",
    "  --brand-focus-ring:\n    0 0 0 2px var(--brand-surface), 0 0 0 4px var(--brand-interaction);",
    "  --rule-ink: 1px solid var(--brand-hairline);",
    "}",
    "",
    ':root[data-theme="dark"] {',
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.dark.toLowerCase()};`,
    ),
    "}",
    "",
  ];
  return lines.join("\n");
}

// Matches oxfmt's fill wrapping of long comma lists so `--check` agrees with
// the committed (formatted) file.
function wrapList(value: string) {
  const lines: string[] = [];
  let line = "";
  const items = value.split(", ");
  for (const [index, item] of items.entries()) {
    const terminator = index === items.length - 1 ? "" : ",";
    const candidate = line ? `${line} ${item}` : `    ${item}`;
    if (line && `${candidate}${terminator}`.length > 80) {
      lines.push(line);
      line = `    ${item}${terminator}`;
    } else {
      line = `${candidate}${terminator}`;
    }
  }
  lines.push(line);
  return lines.join("\n");
}

function components(hex: string) {
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) throw new Error(`Invalid color ${hex}`);
  return Object.fromEntries(
    ["red", "green", "blue"].map((key, index) => [
      key,
      parseInt(hex.slice(index * 2 + 1, index * 2 + 3), 16) / 255,
    ]),
  );
}

export function renderColorAsset(role: ColorRole) {
  return `${JSON.stringify(
    {
      colors: [
        {
          idiom: "universal",
          color: {
            "color-space": "srgb",
            components: { ...components(role.light), alpha: 1 },
          },
        },
        {
          idiom: "universal",
          color: {
            "color-space": "srgb",
            components: { ...components(role.dark), alpha: 1 },
          },
          appearances: [{ appearance: "luminosity", value: "dark" }],
        },
      ],
      info: { author: "xcode", version: 1 },
    },
    null,
    2,
  )}\n`;
}

export function renderMetricsSwift(values: Record<string, string>) {
  const names = [
    "radius-control",
    "radius-panel",
    "radius-chip",
    "radius-pill",
    "space-1",
    "space-2",
    "space-3",
    // space-4 and space-6 repeat space-3 and space-5 for web's layout scale; native
    // keeps one name per value (FieldGuideTokens.Space).
    "space-5",
  ];
  const declarations = names.map((name) => {
    const value = values[name];
    if (!value || !/^\d+px$/.test(value))
      throw new Error(`Invalid metric ${name}: ${value}`);
    const identifier = name.replace(/-([a-z\d])/g, (_, letter: string) =>
      letter.toUpperCase(),
    );
    return `    static let ${identifier}: CGFloat = ${value.slice(0, -2)}`;
  });
  return [
    "// Generated from packages/design-tokens/tokens.json. Do not edit.",
    "import SwiftUI",
    "",
    "enum FieldGuideMetrics {",
    ...declarations,
    "",
    "    static func domainColor(_ domain: String) -> Color? {",
    "        switch domain {",
    ...Object.entries(assetRoles)
      .filter(([, role]) => role.startsWith("domain-"))
      .map(
        ([asset, role]) =>
          `        case "${role.slice("domain-".length)}": Color("${asset}")`,
      ),
    "        default: nil",
    "        }",
    "    }",
    "",
    "    static func optionColor(_ token: String?) -> Color? {",
    "        switch token {",
    // Option colors describe condition or category; pending actions use their assets directly.
    // Domain hues belong to navigation; domain-tinted options remain neutral chips.
    // Link and work-state colors are not option tokens.
    ...Object.entries(assetRoles)
      .filter(
        ([, role]) =>
          !role.startsWith("action-") &&
          !role.startsWith("domain-") &&
          !role.startsWith("work-") &&
          role !== "link",
      )
      .map(
        ([asset, role]) =>
          `        case "var(--${role})", "var(--brand-${role})": Color("${asset}")`,
      ),
    "        default: nil",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");
}

function sync(path: string, content: string, check: boolean) {
  if (check) {
    if (readFileSync(path, "utf8") !== content) {
      throw new Error(`Design token output is stale: ${path}`);
    }
  } else {
    writeFileSync(path, content);
  }
}

function main() {
  const { colors, aliases, values } = tokens;
  const check = process.argv.includes("--check");
  sync(
    join(root, "packages/design-tokens/brand.css"),
    renderBrandCss(colors, aliases, values),
    check,
  );
  sync(
    join(
      root,
      "apps/apple/CubbyFeatures/Sources/CubbyDesignSystem/FieldGuideMetrics.swift",
    ),
    renderMetricsSwift(values),
    check,
  );
  for (const [asset, role] of Object.entries(assetRoles)) {
    const path = join(
      root,
      `apps/apple/App/Assets.xcassets/${asset}.colorset/Contents.json`,
    );
    if (!check) mkdirSync(dirname(path), { recursive: true });
    sync(path, renderColorAsset(colors[role]), check);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
