import tokenCatalog from "@cubby/design-tokens/catalog.json";
import tokens from "@cubby/design-tokens/tokens.json";

export type ColorRoleName = keyof typeof tokens.colors;
export type TokenScheme = "light" | "dark";

export interface MetricSliderSpec {
  readonly token: keyof typeof tokens.values;
  readonly label: string;
  readonly unit: "px" | "ms";
  readonly defaultValue: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

export interface TokenTweaks {
  readonly colors: Readonly<
    Partial<Record<ColorRoleName, { light?: string; dark?: string }>>
  >;
  readonly values: Readonly<
    Partial<Record<keyof typeof tokens.values, string>>
  >;
}

export const EMPTY_TOKEN_TWEAKS: TokenTweaks = {
  colors: {},
  values: {},
};

const STORAGE_KEY = "cubby:ui-catalog:token-tweaks:v1";

function parseUnitNumber(raw: string, unit: "px" | "ms"): number | null {
  if (!raw.endsWith(unit)) return null;
  const body = raw.slice(0, -unit.length);
  if (!/^-?\d+$/u.test(body)) return null;
  const numeric = Number.parseInt(body, 10);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

export const TWEAKABLE_RADII: readonly MetricSliderSpec[] = tokenCatalog.radii
  .filter((step) => step.token !== "radius-pill")
  .map((step) => {
    const token = step.token as keyof typeof tokens.values;
    return {
      token,
      label: step.name,
      unit: "px" as const,
      defaultValue: step.px,
      min: 0,
      max: 24,
      step: 1,
    };
  });

export const TWEAKABLE_SPACES: readonly MetricSliderSpec[] =
  tokenCatalog.spaces.map((step) => {
    const token = step.token as keyof typeof tokens.values;
    return {
      token,
      label: `${step.name} (${step.token})`,
      unit: "px" as const,
      defaultValue: step.px,
      min: 0,
      max: 48,
      step: 2,
    };
  });

const MOTION_TOKENS = [
  ["exit", "motion-exit"],
  ["fast", "motion-fast"],
  ["standard", "motion-standard"],
  ["slow", "motion-slow"],
] as const;

export const TWEAKABLE_MOTIONS: readonly MetricSliderSpec[] = MOTION_TOKENS.map(
  ([label, token]) => ({
    token,
    label,
    unit: "ms" as const,
    defaultValue: parseUnitNumber(tokens.values[token], "ms") ?? 0,
    min: 0,
    max: 500,
    step: 10,
  }),
);

export const TWEAKABLE_COLOR_GROUPS: readonly {
  readonly id: string;
  readonly label: string;
  readonly rule: string;
  readonly names: readonly ColorRoleName[];
}[] = tokenCatalog.colorGroups.map((group) => ({
  ...group,
  // SAFETY: tools/design-tokens.ts validates catalog.json against tokens.colors.
  names: group.names as readonly ColorRoleName[],
}));

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Normalize a valid 6-digit hex color to lowercase; return null if invalid. */
export function normalizeHex(input: string): string | null {
  const trimmed = input.trim();
  const prefixed = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  return HEX_COLOR.test(prefixed) ? prefixed.toLowerCase() : null;
}

export function defaultColorFor(
  role: ColorRoleName,
  scheme: TokenScheme,
): string {
  return tokens.colors[role][scheme].toLowerCase();
}

export function effectiveColorFor(
  tweaks: TokenTweaks,
  role: ColorRoleName,
  scheme: TokenScheme,
): string {
  return tweaks.colors[role]?.[scheme] ?? defaultColorFor(role, scheme);
}

export function effectiveMetricValue(
  tweaks: TokenTweaks,
  spec: MetricSliderSpec,
): number {
  const override = tweaks.values[spec.token];
  const parsed = override ? parseUnitNumber(override, spec.unit) : null;
  return parsed ?? spec.defaultValue;
}

export function withColorTweak(
  tweaks: TokenTweaks,
  role: ColorRoleName,
  scheme: TokenScheme,
  value: string | null,
): TokenTweaks {
  const normalized = value === null ? null : normalizeHex(value);
  const base = defaultColorFor(role, scheme);
  const existing = tweaks.colors[role] ?? {};
  const nextRole: { light?: string; dark?: string } = { ...existing };

  if (normalized === null || normalized === base) {
    delete nextRole[scheme];
  } else {
    nextRole[scheme] = normalized;
  }

  const nextColors = { ...tweaks.colors };
  if (nextRole.light === undefined && nextRole.dark === undefined) {
    delete nextColors[role];
  } else {
    nextColors[role] = nextRole;
  }
  return { ...tweaks, colors: nextColors };
}

export function withMetricTweak(
  tweaks: TokenTweaks,
  spec: MetricSliderSpec,
  numericValue: number | null,
): TokenTweaks {
  const nextValues = { ...tweaks.values };
  if (numericValue === null || numericValue === spec.defaultValue) {
    delete nextValues[spec.token];
  } else {
    const clamped = Math.min(spec.max, Math.max(spec.min, numericValue));
    nextValues[spec.token] = `${clamped}${spec.unit}`;
  }
  return { ...tweaks, values: nextValues };
}

export function countTokenTweaks(tweaks: TokenTweaks): number {
  let count = Object.keys(tweaks.values).length;
  for (const entry of Object.values(tweaks.colors)) {
    if (entry?.light !== undefined) count += 1;
    if (entry?.dark !== undefined) count += 1;
  }
  return count;
}

/**
 * Emit a scoped CSS override block for active tweaks. Returns `""` when no
 * overrides are set so the default catalog injects zero extra styles.
 */
export function renderTokenOverridesCss(tweaks: TokenTweaks): string {
  const lightDecls: string[] = [];
  const darkDecls: string[] = [];

  for (const [role, entry] of Object.entries(tweaks.colors)) {
    if (!entry) continue;
    if (entry.light !== undefined) {
      lightDecls.push(`  --brand-${role}: ${entry.light};`);
    }
    if (entry.dark !== undefined) {
      darkDecls.push(`  --brand-${role}: ${entry.dark};`);
    }
  }
  for (const [token, value] of Object.entries(tweaks.values)) {
    if (value !== undefined) {
      lightDecls.push(`  --brand-${token}: ${value};`);
    }
  }

  const blocks: string[] = [];
  if (lightDecls.length > 0) {
    blocks.push(`:root,\n[data-theme="light"] {\n${lightDecls.join("\n")}\n}`);
  }
  if (darkDecls.length > 0) {
    blocks.push(
      `:root[data-theme="dark"],\n[data-theme="dark"] {\n${darkDecls.join("\n")}\n}`,
    );
  }
  return blocks.join("\n\n");
}

/** Human- and agent-readable diff of tweaked tokens against `tokens.json`. */
export function renderTokenDiffText(tweaks: TokenTweaks): string {
  const lines: string[] = [];
  for (const [role, entry] of Object.entries(tweaks.colors)) {
    if (!entry || !(role in tokens.colors)) continue;
    const key = role as ColorRoleName;
    if (entry.light !== undefined) {
      lines.push(
        `- colors.${key}.light: ${tokens.colors[key].light} -> ${entry.light.toUpperCase()}`,
      );
    }
    if (entry.dark !== undefined) {
      lines.push(
        `- colors.${key}.dark: ${tokens.colors[key].dark} -> ${entry.dark.toUpperCase()}`,
      );
    }
  }
  for (const [token, value] of Object.entries(tweaks.values)) {
    if (value === undefined || !(token in tokens.values)) continue;
    const key = token as keyof typeof tokens.values;
    lines.push(`- values.${key}: ${tokens.values[key]} -> ${value}`);
  }
  if (lines.length === 0) return "";
  return `packages/design-tokens/tokens.json overrides (${lines.length}):\n${lines.join("\n")}`;
}

function applyStoredColorTweaks(
  base: TokenTweaks,
  rawColors: unknown,
): TokenTweaks {
  if (!rawColors || typeof rawColors !== "object") return base;
  let next = base;
  for (const [role, entry] of Object.entries(
    rawColors as Record<string, unknown>,
  )) {
    if (!(role in tokens.colors) || !entry || typeof entry !== "object")
      continue;
    const colorRole = role as ColorRoleName;
    const pair = entry as Record<string, unknown>;
    if (typeof pair.light === "string") {
      next = withColorTweak(next, colorRole, "light", pair.light);
    }
    if (typeof pair.dark === "string") {
      next = withColorTweak(next, colorRole, "dark", pair.dark);
    }
  }
  return next;
}

function applyStoredValueTweaks(
  base: TokenTweaks,
  rawValues: unknown,
): TokenTweaks {
  if (!rawValues || typeof rawValues !== "object") return base;
  const specs = [...TWEAKABLE_RADII, ...TWEAKABLE_SPACES, ...TWEAKABLE_MOTIONS];
  const byToken = new Map(specs.map((spec) => [spec.token, spec]));
  let next = base;
  for (const [token, value] of Object.entries(
    rawValues as Record<string, unknown>,
  )) {
    const spec = byToken.get(token as keyof typeof tokens.values);
    if (!spec || typeof value !== "string") continue;
    const parsedNum = parseUnitNumber(value, spec.unit);
    if (parsedNum === null) continue;
    next = withMetricTweak(next, spec, parsedNum);
  }
  return next;
}

export function loadStoredTokenTweaks(): TokenTweaks {
  if (typeof window === "undefined") return EMPTY_TOKEN_TWEAKS;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY_TOKEN_TWEAKS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return EMPTY_TOKEN_TWEAKS;
    const record = parsed as Record<string, unknown>;
    const withColors = applyStoredColorTweaks(
      EMPTY_TOKEN_TWEAKS,
      record.colors,
    );
    return applyStoredValueTweaks(withColors, record.values);
  } catch {
    // SILENT: corrupt or inaccessible sessionStorage falls back to default tokens.
    return EMPTY_TOKEN_TWEAKS;
  }
}

interface TokenPreset {
  readonly id: string;
  readonly label: string;
  readonly tweaks: TokenTweaks;
}

/** One-click whole-app palette presets for rapid A/B comparison in `/system/ui`. */
export const TOKEN_PRESETS: readonly TokenPreset[] = [
  {
    id: "rich-orchard",
    label: "Rich Orchard",
    tweaks: EMPTY_TOKEN_TWEAKS,
  },
  {
    id: "electric-bright",
    label: "Electric",
    tweaks: {
      colors: {
        "series-1": { light: "#007bff", dark: "#3b9bff" },
        "series-2": { light: "#ff7a00", dark: "#ff8c24" },
        "series-3": { light: "#a855f7", dark: "#c084fc" },
        "series-5": { light: "#ff3b81", dark: "#ff5c98" },
        "series-6": { light: "#e5a400", dark: "#fde047" },
      },
      values: { "radius-sheet": "16px", "radius-panel": "16px" },
    },
  },
  {
    id: "paper-ink",
    label: "Paper Ink",
    tweaks: {
      colors: {
        canvas: { light: "#f7f7f5", dark: "#0f0f0f" },
        tray: { light: "#ededeb", dark: "#171717" },
        interaction: { light: "#161614", dark: "#f5f4f0" },
        "interaction-hover": { light: "#2c2c28", dark: "#e2e0d8" },
        "on-accent": { light: "#ffffff", dark: "#101110" },
      },
      values: {},
    },
  },
  {
    id: "warm-linen",
    label: "Warm Linen",
    tweaks: {
      colors: {
        canvas: { light: "#f7f4ec", dark: "#131210" },
        tray: { light: "#ede8dc", dark: "#1a1815" },
        inset: { light: "#f2eee4", dark: "#272420" },
      },
      values: {},
    },
  },
];

export function saveStoredTokenTweaks(tweaks: TokenTweaks): void {
  if (typeof window === "undefined") return;
  try {
    if (countTokenTweaks(tweaks) === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tweaks));
    }
  } catch {
    // SILENT: sessionStorage is optional; live tweaks still work in memory.
  }
}
