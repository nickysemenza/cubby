import tokenCatalog from "@cubby/design-tokens/catalog.json";
import tokens from "@cubby/design-tokens/tokens.json";
import { type CSSProperties, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import { Demo, type SpecimenRenderers } from "./specimen-kit";

type ColorName = keyof typeof tokens.colors;

const COLOR_GROUPS: readonly {
  readonly id: string;
  readonly label: string;
  readonly rule: string;
  readonly names: readonly ColorName[];
}[] = tokenCatalog.colorGroups
  .filter((group) => group.id !== "surfaces")
  .map((group) => ({
    ...group,
    // SAFETY: tools/design-tokens.ts generates catalog.json from tokens.colors and validates every key.
    names: group.names as readonly ColorName[],
  }));

function RungLabel({
  name,
  token,
  radius,
}: {
  name: string;
  token: string;
  radius?: string;
}) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
      <span className="font-semibold text-foreground-strong">{name}</span>
      <span className="font-mono text-2xs text-muted-foreground">{token}</span>
      {radius ? (
        <span className="font-mono text-2xs text-muted-foreground">
          radius {radius}
        </span>
      ) : null}
    </p>
  );
}

/**
 * Paper and hairline: Canvas holds Sheets, Sheets hold Wells, each a step
 * smaller in radius. Tray is edge chrome (the sidebar), never a container
 * around a Sheet.
 */
function SurfaceLadderSpecimen() {
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex min-h-40 flex-col gap-2 rounded-tray border border-border bg-tray p-3">
        <RungLabel
          name="Tray"
          token="--brand-tray"
          radius={tokens.values["radius-tray"]}
        />
        <p className="text-xs text-muted-foreground">
          Sidebar and edge chrome only.
        </p>
      </div>
      <div className="min-w-0 border border-dashed border-hairline-strong bg-canvas p-4">
        <RungLabel name="Canvas" token="--brand-canvas" />
        <div className="mt-3 rounded-sheet border border-border bg-sheet p-4">
          <RungLabel
            name="Sheet"
            token="--brand-surface"
            radius={tokens.values["radius-sheet"]}
          />
          <div className="mt-3 rounded-well border border-border bg-well p-3">
            <RungLabel
              name="Well"
              token="--brand-inset"
              radius={tokens.values["radius-well"]}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Each inner radius is smaller than the one around it. Shadows
              belong to floating overlays.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function channel(hex: string, offset: number) {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string) {
  return (
    0.2126 * channel(hex, 1) +
    0.7152 * channel(hex, 3) +
    0.0722 * channel(hex, 5)
  );
}

/** WCAG 2.2 contrast ratio between two `#RRGGBB` colours. */
function contrastRatio(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

type ContrastPair = {
  label: string;
  fg: ColorName;
  bg: ColorName;
  /** 4.5 for text, 3 for borders/marks, 1.08 for surface separation, null when decorative. */
  min: 4.5 | 3 | 1.08 | null;
};

const CONTRAST_PAIRS: readonly ContrastPair[] = [
  { label: "Body text on canvas", fg: "foreground", bg: "canvas", min: 4.5 },
  { label: "Body text on sheet", fg: "foreground", bg: "surface", min: 4.5 },
  {
    label: "Secondary text on sheet",
    fg: "foreground-secondary",
    bg: "surface",
    min: 4.5,
  },
  {
    label: "Muted text on canvas",
    fg: "graphite-secondary",
    bg: "canvas",
    min: 4.5,
  },
  {
    label: "Muted text on well",
    fg: "graphite-secondary",
    bg: "inset",
    min: 4.5,
  },
  { label: "Link on sheet", fg: "link", bg: "surface", min: 4.5 },
  {
    label: "Primary button label",
    fg: "on-accent",
    bg: "interaction",
    min: 4.5,
  },
  { label: "Needs-you badge", fg: "signal-ink", bg: "signal", min: 4.5 },
  {
    label: "Error text on its surface",
    fg: "destructive",
    bg: "destructive-surface",
    min: 4.5,
  },
  {
    label: "Warning text on its surface",
    fg: "warning-ink",
    bg: "warning-surface",
    min: 4.5,
  },
  {
    label: "Positive text on its surface",
    fg: "positive",
    bg: "positive-surface",
    min: 4.5,
  },
  {
    label: "Urgency text on its surface",
    fg: "urgency",
    bg: "urgency-surface",
    min: 4.5,
  },
  { label: "Input border on sheet", fg: "input-border", bg: "surface", min: 3 },
  {
    label: "Data-ink series 2 (Persimmon) on sheet",
    fg: "series-2",
    bg: "surface",
    min: 3,
  },
  {
    label: "Data-ink series 6 (Marigold) on sheet",
    fg: "series-6",
    bg: "surface",
    min: 3,
  },
  {
    label: "Proposal border on sheet",
    fg: "proposal-border",
    bg: "surface",
    min: null,
  },
  { label: "Hairline on sheet", fg: "hairline", bg: "surface", min: null },
  { label: "Sheet on canvas", fg: "surface", bg: "canvas", min: 1.08 },
  { label: "Tray vs inset (distinct)", fg: "tray", bg: "inset", min: null },
];

function RatioCell({
  ratio,
  min,
}: {
  ratio: number;
  min: 4.5 | 3 | 1.08 | null;
}) {
  const label = formatCount(ratio, 2);
  if (min === null)
    return (
      <span className="inline-flex items-center gap-2">
        <span className="font-mono tabular-nums">{label}</span>
        <Badge size="xs" variant="secondary">
          Decorative
        </Badge>
      </span>
    );
  const pass = ratio >= min;
  const grade =
    min === 4.5 && ratio >= 7
      ? "AAA"
      : pass
        ? min === 1.08
          ? "Sep"
          : min === 3
            ? "3:1"
            : "AA"
        : "Fails";
  return (
    <span className="inline-flex items-center gap-2">
      <span className="font-mono tabular-nums">{label}</span>
      <Badge size="xs" variant={pass ? "positive" : "destructive"}>
        {grade}
      </Badge>
    </span>
  );
}

/**
 * Ratios computed from tokens.json for both palettes, so a token edit that
 * drops a pair below its WCAG floor shows here before it ships.
 */
function ContrastSpecimen() {
  return (
    <StaticTable
      aria-label="WCAG contrast ratios for Light and Dark"
      rows={CONTRAST_PAIRS}
      rowKey={(pair) => pair.label}
      className="text-xs"
      columns={[
        {
          id: "pair",
          header: "Pair",
          rowHeader: true,
          cell: (pair) => (
            <span className="flex min-w-60 items-center gap-2 pe-4">
              <span
                aria-hidden
                className="inline-flex h-5 w-8 shrink-0 items-center justify-center rounded-chip border border-border text-2xs font-semibold"
                style={{
                  color: `var(--brand-${pair.fg})`,
                  background: `var(--brand-${pair.bg})`,
                }}
              >
                Aa
              </span>
              <span className="min-w-0">
                <span className="block font-normal text-foreground">
                  {pair.label}
                </span>
                <span className="block font-mono text-2xs font-normal text-muted-foreground">
                  {pair.fg} / {pair.bg}
                </span>
              </span>
            </span>
          ),
        },
        {
          id: "min",
          header: "Needs",
          cellClassName: "font-mono text-muted-foreground tabular-nums",
          cell: (pair) => (pair.min === null ? "None" : `${pair.min}:1`),
        },
        {
          id: "light",
          header: "Light",
          cell: (pair) => (
            <RatioCell
              ratio={contrastRatio(
                tokens.colors[pair.fg].light,
                tokens.colors[pair.bg].light,
              )}
              min={pair.min}
            />
          ),
        },
        {
          id: "dark",
          header: "Dark",
          cell: (pair) => (
            <RatioCell
              ratio={contrastRatio(
                tokens.colors[pair.fg].dark,
                tokens.colors[pair.bg].dark,
              )}
              min={pair.min}
            />
          ),
        },
      ]}
    />
  );
}

function Swatch({ name }: { name: ColorName }) {
  const role = tokens.colors[name];
  // SAFETY: CSSProperties has no index signature for the --swatch custom property.
  const style = { "--swatch": `var(--brand-${name})` } as CSSProperties;
  return (
    <li className="flex min-w-0 items-center gap-2.5" style={style}>
      <span
        aria-hidden
        className="size-9 shrink-0 rounded-well border border-border bg-(--swatch)"
      />
      <span className="min-w-0">
        <span className="block truncate font-mono text-xs text-foreground">
          {name}
        </span>
        <span className="block font-mono text-2xs text-muted-foreground">
          {role.light} / {role.dark}
        </span>
      </span>
    </li>
  );
}

function ColorRolesSpecimen() {
  return (
    <div className="grid gap-6">
      {COLOR_GROUPS.map((group) => (
        <section key={group.id} className="space-y-2">
          <div>
            <h4 className="text-sm font-semibold text-foreground-strong">
              {group.label}
            </h4>
            <p className="text-xs text-muted-foreground">{group.rule}</p>
          </div>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
            {group.names.map((name) => (
              <Swatch key={name} name={name} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

const RADII = tokenCatalog.radii;
const SPACES = tokenCatalog.spaces;

function RadiiSpecimen() {
  return (
    <ul className="flex flex-wrap gap-4">
      {RADII.map(({ token, value }) => (
        <li key={token} className="flex flex-col items-center gap-1.5">
          <span
            aria-hidden
            className="size-16 border border-hairline-strong bg-well"
            style={{ borderRadius: `var(--brand-${token})` }}
          />
          <span className="font-mono text-2xs text-muted-foreground">
            {token} {value}
          </span>
        </li>
      ))}
    </ul>
  );
}

function SpacingSpecimen() {
  return (
    <ul className="grid gap-2">
      {SPACES.map(({ name, token, value }) => (
        <li key={token} className="flex items-center gap-3">
          <span className="w-28 font-mono text-2xs text-muted-foreground">
            {name} {value}
          </span>
          <span
            aria-hidden
            className="h-3 rounded-chip bg-foreground/70"
            style={{ width: `var(--brand-${token})` }}
          />
        </li>
      ))}
    </ul>
  );
}

const TYPE_SCALE = [
  {
    label: "H1, 22px / 650",
    className: "font-display text-xl font-[650] tracking-[-0.025em]",
  },
  { label: "Large, 16px", className: "text-lg" },
  { label: "Body, 14px", className: "text-base" },
  { label: "Dense control, 13px", className: "text-sm" },
  { label: "Small, 12px", className: "text-xs" },
  { label: "Floor, 11px", className: "text-2xs" },
] as const;

function TypographySpecimen() {
  return (
    <div className="grid gap-4">
      <Demo label="Text (SF Pro, system-ui)" stack>
        {TYPE_SCALE.map((step) => (
          <p key={step.label} className={step.className}>
            <span className="text-muted-foreground">{step.label}</span> Restock
            the pantry before Saturday
          </p>
        ))}
      </Demo>
      <Demo label="Figures (SF Mono, tabular)" stack>
        <p className="font-mono text-hero font-normal tabular-nums">
          $2,481.20
        </p>
        <p className="text-2xs text-muted-foreground">
          Hero figure, 32px / 400
        </p>
        <p className="font-mono text-sm tabular-nums">0123456789 1,280 −4.20</p>
        <p className="eyebrow">Eyebrow utility</p>
      </Demo>
      <p className="font-mono text-2xs [overflow-wrap:anywhere] text-muted-foreground">
        {tokens.values["font-sans"]}
        <br />
        {tokens.values["font-mono"]}
      </p>
    </div>
  );
}

const DURATIONS = [
  "motion-exit",
  "motion-fast",
  "motion-standard",
  "motion-slow",
] as const;

/**
 * Each bar runs its duration on the cozy ease. Reduce motion (the sandbox
 * toggle or the OS setting) settles the bars without animating.
 */
function MotionSpecimen() {
  const [filled, setFilled] = useState(false);
  return (
    <div className="grid gap-4">
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setFilled((value) => !value)}
        >
          <ResetIcon /> Replay
        </Button>
        <span className="font-mono text-2xs text-muted-foreground">
          ease-cozy {tokens.values["ease-cozy"]}
        </span>
      </div>
      <ul className="grid gap-2.5">
        {DURATIONS.map((name) => (
          <li
            key={name}
            className="grid grid-cols-[9rem_minmax(0,1fr)] items-center gap-3"
          >
            <span className="font-mono text-xs text-foreground">
              {name}{" "}
              <span className="text-muted-foreground">
                {tokens.values[name]}
              </span>
            </span>
            <span
              aria-hidden
              className="h-2 overflow-hidden rounded-full bg-well"
            >
              <span
                className="block h-full origin-left rounded-full bg-foreground/70 transition-transform motion-reduce:transition-none"
                style={{
                  transform: `scaleX(${filled ? 1 : 0.04})`,
                  transitionDuration: `var(--brand-${name})`,
                  transitionTimingFunction: "var(--brand-ease-cozy)",
                }}
              />
            </span>
          </li>
        ))}
      </ul>
      <p className="font-mono text-2xs text-muted-foreground">
        ease-move {tokens.values["ease-move"]}
      </p>
    </div>
  );
}

export const tokenSpecimens: SpecimenRenderers<"tokens"> = {
  "surface-ladder": SurfaceLadderSpecimen,
  contrast: ContrastSpecimen,
  "color-roles": ColorRolesSpecimen,
  radii: RadiiSpecimen,
  spacing: SpacingSpecimen,
  typography: TypographySpecimen,
  motion: MotionSpecimen,
};
