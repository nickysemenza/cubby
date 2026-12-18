import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tokens from "../packages/design-tokens/tokens.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Orchard asset roles emitted to Apple Assets.xcassets.
// AccentColor is the primary CTA fill (`interaction`); Interaction is the shared
// selection/link color (`link`); Signal is persimmon attention (`signal`).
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
  InputBorder: "input-border",
  InputBorderHover: "input-border-hover",
  MenuFocus: "menu-focus",
  ProposalBorder: "proposal-border",
  ProposalSurface: "proposal-surface",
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
  Series1: "series-1",
  Series2: "series-2",
  Series3: "series-3",
  Series4: "series-4",
  Series5: "series-5",
  Series6: "series-6",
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
type ColorRoleName = keyof typeof tokens.colors;

interface TokenColorGroupDef {
  readonly id: string;
  readonly label: string;
  readonly rule: string;
  readonly roles: readonly ColorRoleName[];
}

// Single source of truth for how Sunroom colour tokens group in Web and Apple
// (DesignSystemKitchenSinkView). Every key in tokens.json must appear
// in exactly one group; adding a color fails `pnpm check:design-tokens` until grouped.
const TOKEN_COLOR_GROUPS: readonly TokenColorGroupDef[] = [
  {
    id: "surfaces",
    label: "Surface ladder",
    rule: "Flatter paper-and-hairline surfaces: Canvas, Tray (sidebar/edge), Sheet, Well.",
    roles: ["canvas", "tray", "surface", "inset"],
  },
  {
    id: "neutrals",
    label: "Neutrals and ink",
    rule: "Hairlines, input borders, focus fills and text ink.",
    roles: [
      "foreground",
      "foreground-secondary",
      "graphite-secondary",
      "hairline",
      "hairline-strong",
      "input-border",
      "input-border-hover",
      "menu-focus",
      "slate",
      "neutral-status",
    ],
  },
  {
    id: "domains",
    label: "Domain = Place",
    rule: "A record's home area. Never encodes condition.",
    roles: [
      "domain-plan",
      "domain-cook",
      "domain-pantry",
      "domain-garden",
      "domain-house",
      "domain-purchases",
      "domain-finance",
      "domain-plan-surface",
      "domain-cook-surface",
      "domain-pantry-surface",
      "domain-garden-surface",
      "domain-house-surface",
      "domain-purchases-surface",
      "domain-finance-surface",
    ],
  },
  {
    id: "conditions",
    label: "Condition = State",
    rule: "Always a glyph plus a label, never colour alone.",
    roles: [
      "positive",
      "positive-surface",
      "warning",
      "warning-ink",
      "warning-surface",
      "destructive",
      "destructive-surface",
      "info",
      "info-surface",
    ],
  },
  {
    id: "attention",
    label: "Attention = Persimmon",
    rule: "Needs You badges and live counts only.",
    roles: ["signal", "signal-ink"],
  },
  {
    id: "urgency",
    label: "Urgency = Terracotta",
    rule: "Low stock, overdue, the telemetry now line.",
    roles: ["urgency", "urgency-surface"],
  },
  {
    id: "interaction",
    label: "Primary action, links and proposals",
    rule: "One filled CTA per view; links are blue; proposals use a quiet 1px tinted border.",
    roles: [
      "interaction",
      "interaction-hover",
      "on-accent",
      "link",
      "link-surface",
      "proposal-border",
      "proposal-surface",
      "action-create",
      "action-create-surface",
      "action-change",
      "action-change-surface",
    ],
  },
  {
    id: "work",
    label: "Work states",
    rule: "Dispatch, runs and progress meters.",
    roles: [
      "work-needs-ink",
      "work-running",
      "work-done",
      "work-failed",
      "work-stalled",
      "work-stalled-mark",
      "work-queued",
      "work-paused",
      "work-progress-done",
    ],
  },
  {
    id: "categories",
    label: "Categories",
    rule: "Text-safe category inks and tints (4.5:1 AA).",
    roles: [
      "category-1",
      "category-2",
      "category-3",
      "category-4",
      "category-5",
      "category-6",
      "category-7",
      "category-8",
    ],
  },
  {
    id: "series",
    label: "Data-ink series",
    rule: "Rich Orchard graphical fills for bars, donuts, waffles, and dots (3:1 non-text AA).",
    roles: [
      "series-1",
      "series-2",
      "series-3",
      "series-4",
      "series-5",
      "series-6",
    ],
  },
];

const SPACE_STEPS = [
  ["xs", "space-1"],
  ["sm", "space-2"],
  ["md", "space-3"],
  ["lg", "space-4"],
  ["xl", "space-5"],
  ["xxl", "space-6"],
] as const;

const RADIUS_STEPS = [
  ["tray", "radius-tray"],
  ["sheet", "radius-sheet"],
  ["well", "radius-well"],
  ["control", "radius-control"],
  ["panel", "radius-panel"],
  ["chip", "radius-chip"],
  ["pill", "radius-pill"],
] as const;

const assetByRole = new Map<string, string>(
  Object.entries(assetRoles).map(([asset, role]) => [role, asset]),
);

function assertColorGroupsCoverAll(colors: Record<string, ColorRole>) {
  const seen = new Set<string>();
  for (const group of TOKEN_COLOR_GROUPS) {
    for (const role of group.roles) {
      if (!(role in colors)) {
        throw new Error(
          `Token color group "${group.id}" names unknown role: ${role}`,
        );
      }
      if (seen.has(role)) {
        throw new Error(`Token color role appears in multiple groups: ${role}`);
      }
      seen.add(role);
    }
  }
  const missing = Object.keys(colors).filter((role) => !seen.has(role));
  if (missing.length > 0) {
    throw new Error(
      `Ungrouped color roles in tokens.json: ${missing.join(", ")}`,
    );
  }
}

export function renderCatalogJson(values: Record<string, string>) {
  const pxValue = (token: string) => {
    const raw = values[token];
    if (!raw || !/^\d+px$/.test(raw)) {
      throw new Error(`Invalid metric ${token}: ${raw}`);
    }
    return Number(raw.slice(0, -2));
  };
  const json = `${JSON.stringify(
    {
      colorGroups: TOKEN_COLOR_GROUPS.map((group) => ({
        id: group.id,
        label: group.label,
        rule: group.rule,
        names: [...group.roles],
      })),
      radii: RADIUS_STEPS.map(([name, token]) => ({
        name,
        token,
        value: values[token],
        px: pxValue(token),
      })),
      spaces: SPACE_STEPS.map(([name, token]) => ({
        name,
        token,
        value: values[token],
        px: pxValue(token),
      })),
    },
    null,
    2,
  )}\n`;
  // Match oxfmt's single-line collapse for short string arrays so `--check` agrees with formatted output.
  return json.replace(
    /^([ ]+"names": )\[\n((?:[ ]+"[^"]+",?\n)+)[ ]+\]/gm,
    (whole, prefix: string, body: string) => {
      const items = [...body.matchAll(/"([^"]+)"/g)].map((m) =>
        JSON.stringify(m[1]),
      );
      const inline = `${prefix}[${items.join(", ")}]`;
      return inline.length <= 80 ? inline : whole;
    },
  );
}

type HeatSteps = { light: readonly number[]; dark: readonly number[] };

/** Heat steps count from 1: `--brand-heat-1` is the lightest mix. */
const heatDeclarations = (steps: readonly number[]) =>
  steps.map((percent, index) => `  --brand-heat-${index + 1}: ${percent}%;`);

function assertHeatSteps(heat: HeatSteps) {
  for (const scheme of ["light", "dark"] as const) {
    const steps = heat[scheme];
    const rising = steps.every(
      (percent, index) => percent > (steps[index - 1] ?? 0) && percent < 100,
    );
    if (steps.length !== heat.light.length || !rising) {
      throw new Error(
        `Heat steps (${scheme}) must rise between 0 and 100, one per light step: ${steps.join(", ")}`,
      );
    }
  }
}

export function renderBrandCss(
  roles: Record<string, ColorRole>,
  values: Record<string, string>,
  heat: HeatSteps,
) {
  const lines = [
    "/* Generated from tokens.json. Edit the source and run pnpm generate. */",
    "/* A nested data-theme subtree re-scopes either palette, so a Light pane",
    "   renders inside Dark and back. */",
    ":root,",
    '[data-theme="light"] {',
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.light.toLowerCase()};`,
    ),
    ...Object.entries(values).map(([name, value]) => {
      const declaration = `  --brand-${name}: ${value};`;
      return declaration.length > 80
        ? `  --brand-${name}:\n${wrapList(`${value};`)}`
        : declaration;
    }),
    ...heatDeclarations(heat.light),
    "  --brand-radius-inner-control: 6px;",
    "  --brand-radius-inner-chip: 3px;",
    "  --brand-elevation-sheet: inset 0 0 0 1px\n    color-mix(in srgb, var(--brand-foreground) 7%, transparent);",
    "  --brand-elevation-popover:\n    0 12px 36px rgb(20 18 14 / 0.14), 0 2px 8px rgb(20 18 14 / 0.06);",
    "}",
    "",
    ':root[data-theme="dark"],',
    '[data-theme="dark"] {',
    ...Object.entries(roles).map(
      ([name, role]) => `  --brand-${name}: ${role.dark.toLowerCase()};`,
    ),
    ...heatDeclarations(heat.dark),
    "  --brand-elevation-sheet: inset 0 0 0 1px\n    color-mix(in srgb, var(--brand-foreground) 9%, transparent);",
    "  --brand-elevation-popover:\n    0 18px 46px rgb(0 0 0 / 0.55), 0 2px 10px rgb(0 0 0 / 0.35);",
    "}",
    "",
    "/* Aliases resolve where they are declared, so each themed subtree redeclares",
    "   them instead of inheriting the root scheme's resolved colours. */",
    ":root,",
    "[data-theme] {",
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
    "  --proposal-border: var(--brand-proposal-border);",
    "  --proposal-surface: var(--brand-proposal-surface);",
    "  --input-border-hover: var(--brand-input-border-hover);",
    "  --menu-focus: var(--brand-menu-focus);",
    ...Array.from(
      { length: 8 },
      (_, index) =>
        `  --category-${index + 1}: var(--brand-category-${index + 1});`,
    ),
    ...Array.from(
      { length: 6 },
      (_, index) =>
        `  --series-${index + 1}: var(--brand-series-${index + 1});`,
    ),
    "  --brand-fill-1: color-mix(in srgb, var(--brand-foreground) 4%, transparent);",
    "  --brand-fill-2: color-mix(in srgb, var(--brand-foreground) 6.5%, transparent);",
    "  --brand-fill-3: color-mix(in srgb, var(--brand-foreground) 11%, transparent);",
    "  --brand-ink-edge: color-mix(in srgb, var(--brand-foreground) 8%, transparent);",
    "  --brand-ink-edge-strong: color-mix(\n    in srgb,\n    var(--brand-foreground) 16%,\n    transparent\n  );",
    "  --brand-focus-ring:\n    0 0 0 2px var(--brand-surface), 0 0 0 4px var(--brand-link);",
    "  --rule-ink: 1px solid var(--brand-hairline);",
    "}",
    "",
  ];
  return lines.join("\n");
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
  return {
    red: parseInt(hex.slice(1, 3), 16) / 255,
    green: parseInt(hex.slice(3, 5), 16) / 255,
    blue: parseInt(hex.slice(5, 7), 16) / 255,
  };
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

export function renderMetricsSwift(
  values: Record<string, string>,
  heat: HeatSteps,
) {
  const heatFractions = (steps: readonly number[]) =>
    steps.map((percent) => (percent / 100).toFixed(2)).join(", ");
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
    "package enum CubbyMetrics {",
    ...declarations,
    "",
    "    /// Calendar heat lenses: the share of a lens hue mixed into Sheet at each step, lightest first.",
    `    static let heatStepsLight: [Double] = [${heatFractions(heat.light)}]`,
    `    static let heatStepsDark: [Double] = [${heatFractions(heat.dark)}]`,
    "",
    "    /// The mix for heat step 1 through the last; 0 outside them.",
    "    static func heatFraction(step: Int, colorScheme: ColorScheme) -> Double {",
    "        let steps = colorScheme == .dark ? heatStepsDark : heatStepsLight",
    "        return steps.indices.contains(step - 1) ? steps[step - 1] : 0",
    "    }",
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
          !role.startsWith("series-") &&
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
    "",
    "    package struct ColorRoleDescriptor: Identifiable, Sendable {",
    "        package let id: String",
    "        package let assetName: String",
    "    }",
    "",
    "    package struct ColorGroupDescriptor: Identifiable, Sendable {",
    "        package let id: String",
    "        package let label: String",
    "        package let rule: String",
    "        package let roles: [ColorRoleDescriptor]",
    "    }",
    "",
    "    package struct MetricStep: Identifiable, Sendable {",
    "        package let id: String",
    "        package let value: CGFloat",
    "    }",
    "",
    "    package static let colorGroups: [ColorGroupDescriptor] = [",
    ...TOKEN_COLOR_GROUPS.map((group) => {
      const swiftRoles = group.roles
        .map((role) => {
          const asset = assetByRole.get(role);
          return asset ? { role, asset } : null;
        })
        .filter(
          (entry): entry is { role: ColorRoleName; asset: string } =>
            entry !== null,
        );
      return [
        "        ColorGroupDescriptor(",
        `            id: ${JSON.stringify(group.id)},`,
        `            label: ${JSON.stringify(group.label)},`,
        `            rule: ${JSON.stringify(group.rule)},`,
        "            roles: [",
        ...swiftRoles.map(
          ({ role, asset }) =>
            `                ColorRoleDescriptor(id: ${JSON.stringify(role)}, assetName: ${JSON.stringify(asset)}),`,
        ),
        "            ]",
        "        ),",
      ].join("\n");
    }),
    "    ]",
    "",
    "    package static let spaceSteps: [MetricStep] = [",
    ...SPACE_STEPS.map(([name, token]) => {
      const id = token.replace(/-([a-z\d])/g, (_, letter: string) =>
        letter.toUpperCase(),
      );
      return `        MetricStep(id: ${JSON.stringify(name)}, value: ${id}),`;
    }),
    "    ]",
    "",
    "    package static let radiusSteps: [MetricStep] = [",
    ...RADIUS_STEPS.map(([name, token]) => {
      const id = token.replace(/-([a-z\d])/g, (_, letter: string) =>
        letter.toUpperCase(),
      );
      return `        MetricStep(id: ${JSON.stringify(name)}, value: ${id}),`;
    }),
    "    ]",
    "}",
    "",
  ].join("\n");
}

function sync(path: string, content: string, check: boolean) {
  let existing: string | undefined;
  try {
    existing = readFileSync(path, "utf8");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
  if (check) {
    if (existing !== content) {
      throw new Error(`Design token output is stale: ${path}`);
    }
  } else if (existing !== content) {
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
    ["input-border", "tray", 3.0],
    ["input-border-hover", "surface", 4.5],
    ["on-accent", "interaction-hover", 4.5],
    ["positive", "tray", 4.5],
    ["work-queued", "tray", 4.5],
    ["work-paused", "tray", 4.5],
    ["neutral-status", "tray", 4.5],
    ["category-1", "surface", 4.5],
    ["category-2", "surface", 4.5],
    ["category-3", "surface", 4.5],
    ["category-4", "surface", 4.5],
    ["category-5", "surface", 4.5],
    ["category-6", "surface", 4.5],
    ["category-7", "surface", 4.5],
    ["category-8", "surface", 4.5],
    // Rich Orchard graphic series fills (WCAG 2.2 AA 1.4.11 non-text contrast).
    ["series-1", "surface", 3.0],
    ["series-2", "surface", 3.0],
    ["series-3", "surface", 3.0],
    ["series-4", "surface", 3.0],
    ["series-5", "surface", 3.0],
    ["series-6", "surface", 3.0],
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
  const inputBorder = colors["input-border"];
  const inputBorderHover = colors["input-border-hover"];
  const surface = colors.surface;
  if (!inputBorder || !inputBorderHover || !surface) {
    throw new Error(
      "Missing input-border / input-border-hover / surface tokens.",
    );
  }
  for (const scheme of ["light", "dark"] as const) {
    const rest = contrastRatio(inputBorder[scheme], surface[scheme]);
    const hover = contrastRatio(inputBorderHover[scheme], surface[scheme]);
    if (hover <= rest) {
      throw new Error(
        `Input border hover must strengthen (${scheme}): hover ${hover.toFixed(2)}:1 <= rest ${rest.toFixed(2)}:1`,
      );
    }
  }
  if (
    colors.interaction?.dark.toLowerCase() === colors.signal?.dark.toLowerCase()
  ) {
    throw new Error(
      "Dark interaction CTA must stay distinct from Citron attention signal.",
    );
  }
  if (
    colors.interaction?.dark.toLowerCase() ===
    colors.positive?.dark.toLowerCase()
  ) {
    throw new Error(
      "Dark interaction CTA must stay distinct from Positive state.",
    );
  }
  // Surface ladder separation & non-duplication guards.
  for (const scheme of ["light", "dark"] as const) {
    const canvasHex = colors.canvas?.[scheme];
    const surfaceHex = colors.surface?.[scheme];
    const trayHex = colors.tray?.[scheme];
    const insetHex = colors.inset?.[scheme];
    const linkSurfaceHex = colors["link-surface"]?.[scheme];
    if (!canvasHex || !surfaceHex || !trayHex || !insetHex || !linkSurfaceHex) {
      throw new Error("Missing core surface roles for ladder guard.");
    }
    const cardGap = contrastRatio(canvasHex, surfaceHex);
    if (cardGap < 1.08) {
      throw new Error(
        `Surface separation too flat (${scheme}): canvas (${canvasHex}) vs surface (${surfaceHex}) is ${cardGap.toFixed(2)}:1 (requires >= 1.08:1)`,
      );
    }
    if (trayHex.toLowerCase() === insetHex.toLowerCase()) {
      throw new Error(
        `Tray and inset must remain distinct (${scheme}): both are ${trayHex}`,
      );
    }
    if (linkSurfaceHex.toLowerCase() === insetHex.toLowerCase()) {
      throw new Error(
        `Link surface must stay distinct from inset (${scheme}): both are ${insetHex}`,
      );
    }
  }
  if (
    relativeLuminance(colors.tray!.dark) >=
    relativeLuminance(colors.surface!.dark)
  ) {
    throw new Error(
      `Dark surface ladder inverted: tray (${colors.tray!.dark}) must be darker than surface (${colors.surface!.dark}).`,
    );
  }
}

function main() {
  const { colors, values, heat } = tokens;
  assertHeatSteps(heat);
  assertContrastFloors(colors);
  assertColorGroupsCoverAll(colors);
  const check = process.argv.includes("--check");
  const brandCss = renderBrandCss(colors, values, heat);
  sync(join(root, "packages/design-tokens/brand.css"), brandCss, check);
  const orchardCss = readFileSync(
    join(root, "packages/design-tokens/orchard.css"),
    "utf8",
  );
  sync(
    join(root, "packages/design-tokens/inline-css.json"),
    `${JSON.stringify({ brandCss, orchardCss }, null, 2)}\n`,
    check,
  );
  sync(
    join(root, "packages/design-tokens/catalog.json"),
    renderCatalogJson(values),
    check,
  );
  sync(
    join(
      root,
      "apps/apple/CubbyFeatures/Sources/CubbyDesignSystem/Tokens/CubbyMetrics.swift",
    ),
    renderMetricsSwift(values, heat),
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
