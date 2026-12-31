import { cn } from "cn";
import { useEffect, useState } from "react";

import type { Icon, IconWeight } from "~/ui/icon";
import { Badge } from "~/ui/primitives/badge";
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  EAGER,
  LAZY,
  OPTION_GLYPH_NAMES,
  type OptionGlyphName,
} from "./option-glyphs.gen";

export type { OptionGlyphName };

const DRAWABLE: ReadonlySet<string> = new Set(OPTION_GLYPH_NAMES);

/**
 * The option glyph a declared icon name draws, or null for a name no option
 * declares (a stale cached roster).
 */
export const optionGlyphName = (
  name: string | null | undefined,
): OptionGlyphName | null =>
  name != null && DRAWABLE.has(name)
    ? // SAFETY: membership in the generated name list checked above.
      (name as OptionGlyphName)
    : null;

const loaded = new Map<OptionGlyphName, Icon>(EAGER);
const pending = new Map<OptionGlyphName, Promise<Icon | null>>();

/** Resolves a glyph once; later renders read the cache synchronously. */
function loadOptionGlyph(name: OptionGlyphName): Promise<Icon | null> {
  const ready = loaded.get(name);
  if (ready) return Promise.resolve(ready);
  const inFlight = pending.get(name);
  if (inFlight) return inFlight;
  const loader = LAZY.get(name);
  if (!loader) return Promise.resolve(null);
  const promise = loader()
    .then((icon) => {
      loaded.set(name, icon);
      return icon;
    })
    .finally(() => pending.delete(name));
  pending.set(name, promise);
  return promise;
}

function useOptionGlyph(name: OptionGlyphName): Icon | null {
  // Keyed by name: a changed `name` never shows the previous glyph while the
  // new one loads.
  const [state, setState] = useState<{
    name: OptionGlyphName;
    icon: Icon | null;
  }>(() => ({ name, icon: loaded.get(name) ?? null }));
  const current = loaded.get(name) ?? (state.name === name ? state.icon : null);
  useEffect(() => {
    if (current) return;
    let live = true;
    void loadOptionGlyph(name).then(
      (icon) => {
        if (live && icon) setState({ name, icon });
      },
      () => {
        // A later mount can retry; keep the glyph's reserved space meanwhile.
      },
    );
    return () => {
      live = false;
    };
  }, [name, current]);
  return current;
}

/**
 * A declared option glyph by icon name. Until a lazy glyph arrives its box is
 * held empty so the chip never reflows.
 */
export function OptionGlyph({
  name,
  color,
  weight = "bold",
  className,
  label,
}: {
  name: OptionGlyphName;
  /** Tint; omitted, the glyph inherits the surrounding ink. */
  color?: string;
  weight?: IconWeight;
  className?: string;
  /** Spoken name when the glyph stands alone; decorative otherwise. */
  label?: string;
}) {
  const Glyph = useOptionGlyph(name);
  const box = cn("inline-block size-3 shrink-0", className);
  if (!Glyph)
    return <span aria-hidden data-option-glyph={name} className={box} />;
  return (
    // oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry
    <Glyph
      data-option-glyph={name}
      weight={weight}
      className={box}
      style={color ? { color } : undefined}
      role={label ? "img" : undefined}
      aria-hidden={label ? undefined : true}
      aria-label={label}
    />
  );
}

/**
 * What kind of record this is, as a compact neutral tag with the option's glyph.
 * Drawn in the title cell at full width and in the detail header.
 */
export function KindTag({
  option,
}: {
  option: { label: string; glyph?: string };
}) {
  const glyph = optionGlyphName(option.glyph);
  return (
    <Badge
      data-kind-tag=""
      variant="secondary"
      size="sm"
      className="ps-1.25 pe-1.5 text-foreground"
    >
      {glyph ? (
        <OptionGlyph name={glyph} className="text-muted-foreground" />
      ) : null}
      {option.label}
    </Badge>
  );
}

export interface KindOptionExplanation {
  targets: string;
  exclusions: string;
  effects: string;
  dependencies: string;
  cost: string;
  recovery: string;
}

const KIND_EXPLANATION_FACTS: readonly {
  key: keyof KindOptionExplanation;
  label: string;
}[] = [
  { key: "targets", label: "Works on" },
  { key: "exclusions", label: "Leaves out" },
  { key: "effects", label: "Effects" },
  { key: "dependencies", label: "Needs" },
  { key: "cost", label: "Cost" },
  { key: "recovery", label: "Recovery" },
];

/**
 * The kind option's declared explanation, folded behind one line: what it
 * targets and leaves out, its effects, dependencies, cost and recovery.
 * Mirrors Apple `KindExplanation` in `StatusPill.swift`.
 */
export function KindExplanation({
  option,
  explanation,
}: {
  option: { label: string };
  explanation: KindOptionExplanation;
}) {
  return (
    <Disclosure summary={`About ${option.label}`}>
      <dl className="grid gap-2 pt-1 text-sm">
        {KIND_EXPLANATION_FACTS.map(({ key, label }) => (
          <div key={key} className="grid gap-0.5">
            <dt className="text-xs font-medium text-muted-foreground">
              {label}
            </dt>
            <dd className="text-foreground">{explanation[key]}</dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}
