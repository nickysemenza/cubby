import { cn } from "cn";
import { useId, useMemo, useState } from "react";

import { copyTextWithToast } from "~/lib/clipboard";
import { formatCount } from "~/lib/number-format";
import { SearchField } from "~/ui/forms/search-field";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";

import {
  type ColorRoleName,
  defaultColorFor,
  effectiveColorFor,
  effectiveMetricValue,
  EMPTY_TOKEN_TWEAKS,
  type MetricSliderSpec,
  normalizeHex,
  renderTokenDiffText,
  renderTokenOverridesCss,
  TOKEN_PRESETS,
  type TokenScheme,
  type TokenTweaks,
  TWEAKABLE_COLOR_GROUPS,
  TWEAKABLE_MOTIONS,
  TWEAKABLE_RADII,
  TWEAKABLE_SPACES,
  withColorTweak,
  withMetricTweak,
} from "./token-tweaker-state";

interface TokenTweakerProps {
  tweaks: TokenTweaks;
  onChange: (next: TokenTweaks) => void;
  onClose: () => void;
}

/**
 * Non-modal live CSS-variable tweaker for `/system/ui`. Mutates `--brand-*`
 * in memory (including both panes in Side-by-side mode and portalled overlays)
 * without touching `tokens.json`.
 */
export function TokenTweaker({ tweaks, onChange, onClose }: TokenTweakerProps) {
  const [query, setQuery] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const colorCount = useMemo(() => {
    let total = 0;
    for (const entry of Object.values(tweaks.colors)) {
      if (entry?.light !== undefined) total += 1;
      if (entry?.dark !== undefined) total += 1;
    }
    return total;
  }, [tweaks.colors]);
  const metricCount = Object.keys(tweaks.values).length;
  const overrideCount = colorCount + metricCount;
  const needle = query.trim().toLocaleLowerCase();

  const filteredGroups = useMemo(() => {
    return TWEAKABLE_COLOR_GROUPS.map((group) => {
      const groupMatches =
        !needle ||
        group.label.toLocaleLowerCase().includes(needle) ||
        group.id.toLocaleLowerCase().includes(needle);
      const names = group.names.filter((name) => {
        const entry = tweaks.colors[name];
        if (changedOnly && !entry) return false;
        return groupMatches || name.toLocaleLowerCase().includes(needle);
      });
      return { ...group, names };
    }).filter((group) => group.names.length > 0);
  }, [needle, changedOnly, tweaks.colors]);

  const handleCopyCss = () => {
    const css = renderTokenOverridesCss(tweaks);
    if (!css) return;
    void copyTextWithToast(css, "Token CSS overrides copied");
  };

  const handleCopyDiff = () => {
    const diff = renderTokenDiffText(tweaks);
    if (!diff) return;
    void copyTextWithToast(diff, "Token diff copied");
  };

  return (
    <aside
      aria-label="Live token tweaker"
      data-testid="ui-catalog-token-tweaker"
      className="flex min-w-0 flex-col rounded-sheet bg-sheet shadow-sheet xl:sticky xl:top-[calc(var(--app-chrome-top,0px)+var(--sandbox-bar-height,48px)+12px)] xl:max-h-[calc(100dvh-var(--app-chrome-top,0px)-var(--sandbox-bar-height,48px)-24px)] xl:self-start"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground-strong">
            Token tweaker
          </h2>
          {overrideCount > 0 ? (
            <Badge
              variant="signal"
              size="xs"
              className="font-mono tabular-nums"
            >
              {formatCount(overrideCount)}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={overrideCount === 0}
            title="Copy CSS variable overrides"
            onClick={handleCopyCss}
          >
            <CopyIcon /> CSS
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={overrideCount === 0}
            title="Copy tokens.json diff summary"
            onClick={handleCopyDiff}
          >
            <CopyIcon /> Diff
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={overrideCount === 0}
            aria-label="Reset all token overrides"
            title="Reset all"
            onClick={() => onChange(EMPTY_TOKEN_TWEAKS)}
          >
            <ResetIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Close token tweaker"
            onClick={onClose}
          >
            <CloseIcon />
          </Button>
        </div>
      </header>

      <Tabs defaultValue="colors" className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <TabsList variant="line">
            <TabsTrigger value="colors" count={colorCount || undefined}>
              Colors
            </TabsTrigger>
            <TabsTrigger value="metrics" count={metricCount || undefined}>
              Metrics
            </TabsTrigger>
          </TabsList>
          <span className="text-2xs text-muted-foreground">Web live only</span>
        </div>

        <TabsContent
          value="colors"
          className="flex min-h-0 flex-1 flex-col gap-2.5 p-3"
        >
          <div className="flex flex-wrap items-center gap-1">
            {TOKEN_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                variant="outline"
                size="xs"
                className="rounded-full px-2.5"
                onClick={() => onChange(preset.tweaks)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <SearchField
              label="Filter color tokens"
              placeholder="Filter color roles"
              value={query}
              onChange={setQuery}
              className="min-w-0 flex-1"
            />
            {colorCount > 0 || changedOnly ? (
              <Button
                variant="outline"
                size="sm"
                aria-pressed={changedOnly}
                className="shrink-0 aria-pressed:bg-well"
                onClick={() => setChangedOnly((current) => !current)}
              >
                Changed
              </Button>
            ) : null}
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_1.5rem] items-center gap-x-2 border-b border-border pb-1 text-2xs font-medium text-muted-foreground">
            <span>Role</span>
            <span className="w-[4.75rem] text-center">Light</span>
            <span className="w-[4.75rem] text-center">Dark</span>
            <span className="sr-only">Reset</span>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
            {filteredGroups.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                No matching colour roles.
              </p>
            ) : (
              filteredGroups.map((group) => (
                <section key={group.id} className="space-y-1.5">
                  <h3 className="text-2xs font-semibold tracking-[0.02em] text-muted-foreground">
                    {group.label}
                  </h3>
                  <ul className="space-y-1">
                    {group.names.map((role) => (
                      <ColorTokenRow
                        key={role}
                        role={role}
                        tweaks={tweaks}
                        onChange={onChange}
                      />
                    ))}
                  </ul>
                </section>
              ))
            )}
          </div>
        </TabsContent>

        <TabsContent
          value="metrics"
          className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3"
        >
          <MetricGroup
            title="Radii"
            specs={TWEAKABLE_RADII}
            tweaks={tweaks}
            onChange={onChange}
          />
          <MetricGroup
            title="Spacing"
            specs={TWEAKABLE_SPACES}
            tweaks={tweaks}
            onChange={onChange}
          />
          <MetricGroup
            title="Motion"
            specs={TWEAKABLE_MOTIONS}
            tweaks={tweaks}
            onChange={onChange}
          />
        </TabsContent>
      </Tabs>
    </aside>
  );
}

function ColorTokenRow({
  role,
  tweaks,
  onChange,
}: {
  role: ColorRoleName;
  tweaks: TokenTweaks;
  onChange: (next: TokenTweaks) => void;
}) {
  const entry = tweaks.colors[role];
  const modified = entry !== undefined;
  return (
    <li
      data-token-row={role}
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto_auto_1.5rem] items-center gap-x-2 rounded-control px-1 py-0.5",
        modified && "bg-well",
      )}
    >
      <span
        className="truncate font-mono text-2xs text-foreground"
        title={`--brand-${role}`}
      >
        {role}
      </span>
      {(["light", "dark"] as const).map((scheme) => (
        <HexColorCell
          key={scheme}
          role={role}
          scheme={scheme}
          value={effectiveColorFor(tweaks, role, scheme)}
          changed={entry?.[scheme] !== undefined}
          onPick={(hex) => onChange(withColorTweak(tweaks, role, scheme, hex))}
        />
      ))}
      <div className="flex justify-end">
        {modified ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Reset ${role}`}
            title={`Reset ${role} (${defaultColorFor(role, "light")} / ${defaultColorFor(role, "dark")})`}
            onClick={() => {
              const clearedLight = withColorTweak(tweaks, role, "light", null);
              onChange(withColorTweak(clearedLight, role, "dark", null));
            }}
          >
            <ResetIcon />
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function HexColorCell({
  role,
  scheme,
  value,
  changed,
  onPick,
}: {
  role: ColorRoleName;
  scheme: TokenScheme;
  value: string;
  changed: boolean;
  onPick: (hex: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const invalid =
    draft !== null && draft.trim().length > 0 && normalizeHex(draft) === null;
  return (
    <div
      className={cn(
        "flex w-24 items-center gap-1.5 rounded-chip border bg-sheet px-1 py-0.5",
        invalid
          ? "border-destructive"
          : changed
            ? "border-link"
            : "border-border",
      )}
    >
      <input
        type="color"
        aria-label={`${role} ${scheme} swatch`}
        value={value}
        onChange={(event) => {
          setDraft(null);
          onPick(event.target.value);
        }}
        className="size-6 shrink-0 cursor-pointer border-0 bg-transparent p-0"
      />
      <input
        type="text"
        aria-label={`${role} ${scheme} hex`}
        aria-invalid={invalid || undefined}
        value={shown.replace(/^#/, "")}
        maxLength={7}
        spellCheck={false}
        onFocus={() => setDraft(value)}
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          const valid = normalizeHex(raw);
          if (valid) onPick(valid);
        }}
        onBlur={() => setDraft(null)}
        className="w-full min-w-0 bg-transparent font-mono text-2xs text-foreground outline-none"
      />
    </div>
  );
}

function MetricGroup({
  title,
  specs,
  tweaks,
  onChange,
}: {
  title: string;
  specs: readonly MetricSliderSpec[];
  tweaks: TokenTweaks;
  onChange: (next: TokenTweaks) => void;
}) {
  return (
    <section className="space-y-2.5">
      <h3 className="text-2xs font-semibold tracking-[0.02em] text-muted-foreground">
        {title}
      </h3>
      <ul className="space-y-2.5">
        {specs.map((spec) => (
          <MetricSliderRow
            key={spec.token}
            spec={spec}
            value={effectiveMetricValue(tweaks, spec)}
            modified={tweaks.values[spec.token] !== undefined}
            onChange={(next) => onChange(withMetricTweak(tweaks, spec, next))}
          />
        ))}
      </ul>
    </section>
  );
}

function MetricSliderRow({
  spec,
  value,
  modified,
  onChange,
}: {
  spec: MetricSliderSpec;
  value: number;
  modified: boolean;
  onChange: (next: number | null) => void;
}) {
  const id = useId();
  return (
    <li
      data-metric-row={spec.token}
      className={cn(
        "space-y-1 rounded-control px-1.5 py-1",
        modified && "bg-well",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={id}
          className="truncate font-mono text-2xs text-foreground"
        >
          {spec.label}
        </label>
        <div className="flex items-center gap-1">
          <span className="font-mono text-2xs text-foreground-strong tabular-nums">
            {formatCount(value)}
            {spec.unit}
          </span>
          {modified ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Reset ${spec.token}`}
              onClick={() => onChange(null)}
            >
              <ResetIcon />
            </Button>
          ) : null}
        </div>
      </div>
      <input
        id={id}
        type="range"
        min={spec.min}
        max={spec.max}
        step={spec.step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-primary"
      />
    </li>
  );
}
