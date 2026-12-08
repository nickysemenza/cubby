import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tokens from "../packages/design-tokens/tokens.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Unified Sunroom Hybrid (Botanica) asset roles emitted to Apple Assets.xcassets.
// AccentColor is the primary CTA fill (`interaction`); Interaction is the shared
// selection/link cobalt (`link`); Signal is citron attention (`signal`).
const assetRoles = {
  AccentColor: "interaction",
  Interaction: "link",
  LinkSurface: "link-surface",
  OnAccent: "on-accent",
  Foreground: "foreground",
  ForegroundSecondary: "foreground-secondary",
  GraphiteSecondary: "graphite-secondary",
  Signal: "signal",
  SignalInk: "signal-ink",
  Urgency: "urgency",
  UrgencySurface: "urgency-surface",
  ActionCreate: "action-create",
  ActionCreateSurface: "action-create-surface",
  ActionChange: "action-change",
  ActionChangeSurface: "action-change-surface",
  Canvas: "canvas",
  Tray: "tray",
  Surface: "surface",
  Inset: "inset",
  Hairline: "hairline",
  HairlineStrong: "hairline-strong",
  Positive: "positive",
  Warning: "warning",
  WarningInk: "warning-ink",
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
  DomainPlanSurface: "domain-plan-surface",
  DomainCookSurface: "domain-cook-surface",
  DomainPantrySurface: "domain-pantry-surface",
  DomainGardenSurface: "domain-garden-surface",
  DomainHouseSurface: "domain-house-surface",
  DomainPurchasesSurface: "domain-purchases-surface",
  DomainFinanceSurface: "domain-finance-surface",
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
  values: Record<string, string>,
  iridescentCss: string,
) {
  const iridFormatted = formatGradientCss(iridescentCss);
  const lines = [
    "/* Generated from tokens.json. Edit the source and run pnpm generate. */",
    ":root {",
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.light.toLowerCase()};`,
    ),
    ...Object.entries(values).map(([name, value]) => {
      const declaration = `  --brand-${name}: ${value};`;
      return declaration.length > 80
        ? `  --brand-${name}:\n${wrapList(`${value};`)}`
        : declaration;
    }),
    `  --brand-iridescent-border: ${iridFormatted};`,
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
    "  --urgency: var(--brand-urgency);",
    "  --urgency-surface: var(--brand-urgency-surface);",
    "  --signal-ink: var(--brand-signal-ink);",
    "  --link-surface: var(--brand-link-surface);",
    ...Array.from(
      { length: 8 },
      (_, index) =>
        `  --category-${index + 1}: var(--brand-category-${index + 1});`,
    ),
    "  --brand-elevation-sheet:\n    0 1px 2px rgb(26 25 22 / 0.05), 0 4px 14px rgb(26 25 22 / 0.035);",
    "  --brand-elevation-popover:\n    0 12px 36px rgb(20 18 14 / 0.16), 0 2px 8px rgb(20 18 14 / 0.08);",
    "  --brand-focus-ring:\n    0 0 0 2px var(--brand-surface), 0 0 0 4px var(--brand-link);",
    "  --rule-ink: 1px solid var(--brand-hairline);",
    "}",
    "",
    ':root[data-theme="dark"] {',
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.dark.toLowerCase()};`,
    ),
    "  --brand-elevation-sheet:\n    0 1px 2px rgb(0 0 0 / 0.35), 0 6px 18px rgb(0 0 0 / 0.25);",
    "  --brand-elevation-popover:\n    0 18px 46px rgb(0 0 0 / 0.55), 0 2px 10px rgb(0 0 0 / 0.35),\n    0 0 0 1px rgb(242 239 232 / 0.06);",
    "}",
    "",
  ];
  return lines.join("\n");
}

// Matches oxfmt's fill wrapping of long comma lists so `--check` agrees with
// the committed (formatted) file.
function formatGradientCss(css: string) {
  const match = /^([a-z-]+)\((.+)\)$/i.exec(css.trim());
  if (!match) return css.toLowerCase();
  const [, fn, inner] = match;
  const parts = inner!.split(",").map((part) => part.trim().toLowerCase());
  return `${fn}(\n${parts.map((part) => `    ${part}`).join(",\n")}\n  )`;
}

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

function swiftHexLiteral(hex: string) {
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) throw new Error(`Invalid color ${hex}`);
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `Color(.sRGB, red: ${r} / 255, green: ${g} / 255, blue: ${b} / 255)`;
}

export function renderMetricsSwift(
  values: Record<string, string>,
  swiftStops: readonly string[],
) {
  const names = [
    "radius-tray",
    "radius-sheet",
    "radius-well",
    "radius-control",
    "radius-panel",
    "radius-chip",
    "radius-pill",
    "space-1",
    "space-2",
    "space-3",
    "space-4",
    "space-5",
    "space-6",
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
  const domainColors = Object.entries(assetRoles).filter(
    ([, role]) => role.startsWith("domain-") && !role.endsWith("-surface"),
  );
  const domainSurfaceColors = Object.entries(assetRoles).filter(
    ([, role]) => role.startsWith("domain-") && role.endsWith("-surface"),
  );
  return [
    "// Generated from packages/design-tokens/tokens.json. Do not edit.",
    "import SwiftUI",
    "",
    "enum CubbyMetrics {",
    ...declarations,
    "",
    "    /// Reserved exclusively for unconfirmed AI/machinery proposals.",
    "    static let iridescentProposalStops: [Color] = [",
    ...swiftStops.map((hex) => `        ${swiftHexLiteral(hex)},`),
    "    ]",
    "",
    "    static func domainColor(_ domain: String) -> Color? {",
    "        switch domain {",
    ...domainColors.map(
      ([asset, role]) =>
        `        case "${role.slice("domain-".length)}": Color("${asset}")`,
    ),
    "        default: nil",
    "        }",
    "    }",
    "",
    "    static func domainSurfaceColor(_ domain: String) -> Color? {",
    "        switch domain {",
    ...domainSurfaceColors.map(
      ([asset, role]) =>
        `        case "${role.slice("domain-".length, -"-surface".length)}": Color("${asset}")`,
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
          role !== "link" &&
          role !== "link-surface" &&
          role !== "foreground" &&
          role !== "foreground-secondary" &&
          role !== "graphite-secondary" &&
          role !== "on-accent" &&
          role !== "signal-ink" &&
          role !== "warning-ink",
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
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function relativeLuminance(hex: string) {
  const { red, green, blue } = components(hex);
  const linear = (channel: number) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrastRatio(first: string, second: string) {
  const l1 = relativeLuminance(first);
  const l2 = relativeLuminance(second);
  const [bright, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (bright + 0.05) / (dark + 0.05);
}

function assertContrastFloors(colors: Record<string, ColorRole>) {
  const pairs: ReadonlyArray<readonly [string, string, number]> = [
    // Ink ladder across every concentric surface (WCAG 2.2 AA 1.4.3).
    ["foreground", "canvas", 4.5],
    ["foreground", "tray", 4.5],
    ["foreground", "surface", 4.5],
    ["foreground", "inset", 4.5],
    ["foreground-secondary", "canvas", 4.5],
    ["foreground-secondary", "tray", 4.5],
    ["foreground-secondary", "surface", 4.5],
    ["foreground-secondary", "inset", 4.5],
    ["graphite-secondary", "canvas", 4.5],
    ["graphite-secondary", "tray", 4.5],
    ["graphite-secondary", "surface", 4.5],
    ["graphite-secondary", "inset", 4.5],
    // CTA, signal, and semantic badge/text pairs.
    ["on-accent", "interaction", 4.5],
    ["signal-ink", "signal", 4.5],
    ["work-needs-ink", "signal", 4.5],
    ["urgency", "urgency-surface", 4.5],
    ["urgency", "surface", 4.5],
    ["warning", "warning-surface", 4.5],
    ["warning", "surface", 4.5],
    ["warning-ink", "warning-surface", 4.5],
    ["positive", "positive-surface", 4.5],
    ["positive", "surface", 4.5],
    ["destructive", "destructive-surface", 4.5],
    ["destructive", "surface", 4.5],
    ["info", "info-surface", 4.5],
    ["info", "surface", 4.5],
    ["link", "link-surface", 4.5],
    ["link", "surface", 4.5],
    ["action-change", "action-change-surface", 4.5],
    // Domain inks on tinted domain surfaces.
    ["domain-plan", "domain-plan-surface", 4.5],
    ["domain-cook", "domain-cook-surface", 4.5],
    ["domain-pantry", "domain-pantry-surface", 4.5],
    ["domain-garden", "domain-garden-surface", 4.5],
    ["domain-house", "domain-house-surface", 4.5],
    ["domain-purchases", "domain-purchases-surface", 4.5],
    ["domain-finance", "domain-finance-surface", 4.5],
    // Non-text form control border contrast (WCAG 2.2 AA 1.4.11).
    ["input-border", "surface", 3.0],
  ];
  for (const [fg, bg, minimum] of pairs) {
    const fgRole = colors[fg];
    const bgRole = colors[bg];
    if (!fgRole || !bgRole) {
      throw new Error(`Missing color role for contrast guard: ${fg} / ${bg}`);
    }
    for (const scheme of ["light", "dark"] as const) {
      const ratio = contrastRatio(fgRole[scheme], bgRole[scheme]);
      if (ratio < minimum) {
        throw new Error(
          `Design token contrast failure (${scheme}): ${fg} (${fgRole[scheme]}) on ${bg} (${bgRole[scheme]}) is ${ratio.toFixed(2)}:1 (requires >= ${minimum}:1)`,
        );
      }
    }
  }
  if (
    colors.interaction?.dark.toLowerCase() === colors.signal?.dark.toLowerCase()
  ) {
    throw new Error(
      "Warm Dark interaction CTA must stay distinct from Citron attention signal.",
    );
  }
}

function main() {
  const { colors, values, iridescentProposalBorder } = tokens;
  assertContrastFloors(colors);
  const check = process.argv.includes("--check");
  sync(
    join(root, "packages/design-tokens/brand.css"),
    renderBrandCss(colors, values, iridescentProposalBorder.css),
    check,
  );
  sync(
    join(
      root,
      "apps/apple/CubbyFeatures/Sources/CubbyDesignSystem/Tokens/CubbyMetrics.swift",
    ),
    renderMetricsSwift(values, iridescentProposalBorder.swiftStops),
    check,
  );
  for (const [asset, role] of Object.entries(assetRoles)) {
    const path = join(
      root,
      `apps/apple/App/Assets.xcassets/${asset}.colorset/Contents.json`,
    );
    sync(path, renderColorAsset(colors[role]), check);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
