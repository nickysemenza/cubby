import tokenCatalog from "@cubby/design-tokens/catalog.json";
import tokens from "@cubby/design-tokens/tokens.json";
import type { CSSProperties } from "react";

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
    // SAFETY: scripts/design-tokens.ts generates catalog.json from tokens.colors and validates every key.
    names: group.names as readonly ColorName[],
  }));

const LADDER = [
  {
    name: "Canvas",
    token: "--brand-canvas",
    className: "bg-canvas",
    radius: "—",
  },
  {
    name: "Tray",
    token: "--brand-tray",
    className: "bg-tray rounded-tray border border-border",
    radius: tokens.values["radius-tray"],
  },
  {
    name: "Sheet",
    token: "--brand-surface",
    className:
      "bg-sheet rounded-sheet border border-border shadow-[var(--shadow-sheet)]",
    radius: tokens.values["radius-sheet"],
  },
  {
    name: "Well",
    token: "--brand-inset",
    className: "bg-well rounded-well border border-border",
    radius: tokens.values["radius-well"],
  },
] as const;

function SurfaceLadderSpecimen() {
  const [canvas, tray, sheet, well] = LADDER;
  const label = (rung: (typeof LADDER)[number]) => (
    <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
      <span className="font-semibold text-foreground-strong">{rung.name}</span>
      <span className="font-mono text-muted-foreground">{rung.token}</span>
      <span className="font-mono text-muted-foreground">r {rung.radius}</span>
    </p>
  );
  return (
    <div className={`${canvas.className} rounded-tray p-4`}>
      {label(canvas)}
      <div className={`${tray.className} mt-3 p-4`}>
        {label(tray)}
        <div className={`${sheet.className} mt-3 p-4`}>
          {label(sheet)}
          <div className={`${well.className} mt-3 p-4`}>
            {label(well)}
            <p className="mt-1 text-xs text-muted-foreground">
              Each inner radius is smaller than the one around it.
            </p>
          </div>
        </div>
      </div>
    </div>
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
          {role.light} · {role.dark}
        </span>
      </span>
    </li>
  );
}

function ColorRolesSpecimen() {
  return (
    <div className="grid gap-6">
      {COLOR_GROUPS.map((group) => (
        <div key={group.label} className="space-y-2">
          <p className="text-sm font-semibold text-foreground-strong">
            {group.label}{" "}
            <span className="font-normal text-muted-foreground">
              {group.rule}
            </span>
          </p>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
            {group.names.map((name) => (
              <Swatch key={name} name={name} />
            ))}
          </ul>
        </div>
      ))}
      <div className="space-y-2">
        <p className="text-sm font-semibold text-foreground-strong">
          Iridescent hairline{" "}
          <span className="font-normal text-muted-foreground">
            {tokens.iridescentProposalBorder.rule}
          </span>
        </p>
        <div className="iridescent-proposal-frame max-w-xs">
          <div className="iridescent-proposal-inner p-3 text-xs">
            --brand-iridescent-border
          </div>
        </div>
      </div>
    </div>
  );
}

const RADII = tokenCatalog.radii;
const SPACES = tokenCatalog.spaces;
const MOTION = Object.entries(tokens.values).filter(
  ([name]) => name.startsWith("motion-") || name.startsWith("ease-"),
);

function RadiiSpecimen() {
  return (
    <ul className="flex flex-wrap gap-4">
      {RADII.map(({ token, value }) => (
        <li key={token} className="flex flex-col items-center gap-1.5">
          <span
            aria-hidden
            className="size-16 border border-hairline-strong bg-well"
            // SAFETY: CSSProperties accepts a var() string for borderRadius.
            style={{ borderRadius: `var(--brand-${token})` } as CSSProperties}
          />
          <span className="font-mono text-2xs text-muted-foreground">
            {token} · {value}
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
            {name} · {value}
          </span>
          <span
            aria-hidden
            className="h-3 rounded-chip bg-primary"
            style={{ width: `var(--brand-${token})` }}
          />
        </li>
      ))}
    </ul>
  );
}

const TYPE_SCALE = [
  {
    label: "H1 · 22px / 650",
    className: "font-display text-xl font-[650] tracking-[-0.025em]",
  },
  { label: "Lg · 16px", className: "text-lg" },
  { label: "Base · 14px body", className: "text-base" },
  { label: "Sm · 13px dense control", className: "text-sm" },
  { label: "Xs · 12px", className: "text-xs" },
  { label: "2xs · 11px floor", className: "text-2xs" },
] as const;

function TypographySpecimen() {
  return (
    <div className="grid gap-4">
      <Demo label="Text (SF Pro / system-ui)" stack>
        {TYPE_SCALE.map((step) => (
          <p key={step.label} className={step.className}>
            {step.label} — Restock the pantry before Saturday
          </p>
        ))}
      </Demo>
      <Demo label="Figures (SF Mono, tabular)" stack>
        <p className="font-mono text-[2rem] leading-none font-normal tabular-nums">
          $2,481.20
        </p>
        <p className="font-mono text-sm tabular-nums">
          0123456789 · 1,280 · −4.20
        </p>
        <p className="eyebrow">Eyebrow utility</p>
      </Demo>
      <p className="font-mono text-2xs text-muted-foreground">
        {tokens.values["font-sans"]}
        <br />
        {tokens.values["font-mono"]}
      </p>
    </div>
  );
}

function MotionSpecimen() {
  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {MOTION.map(([name, value]) => (
        <li key={name} className="flex min-w-0 items-baseline gap-2">
          <span className="font-mono text-xs text-foreground">{name}</span>
          <span className="truncate font-mono text-2xs text-muted-foreground">
            {value}
          </span>
        </li>
      ))}
    </ul>
  );
}

export const tokenSpecimens: SpecimenRenderers<"tokens"> = {
  "surface-ladder": SurfaceLadderSpecimen,
  "color-roles": ColorRolesSpecimen,
  radii: RadiiSpecimen,
  spacing: SpacingSpecimen,
  typography: TypographySpecimen,
  motion: MotionSpecimen,
};
