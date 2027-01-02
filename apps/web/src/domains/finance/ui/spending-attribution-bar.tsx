import type {
  ContributionRole,
  LedgerPartyKind,
} from "@cubby/schemas/ledger-party";
import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { cn } from "cn";
import type { KeyboardEvent, MouseEvent } from "react";

import { formatPlotValue } from "~/domains/plot/ui/plot-format";
import { seriesDisplayLabel } from "~/domains/plot/ui/plot-legend";
import { resolvePartyColorVar } from "~/lib/chart-theme";
import { formatPercent } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Row } from "~/ui/surfaces/row";

export interface SpendingPartySummary {
  key: string;
  label: string;
  kind: LedgerPartyKind | "unattributed";
  colorVar: string;
  totalCents: number;
  isUnresolved: boolean;
}

/**
 * Merges the live LedgerParty roster with the current window's attribution
 * breakdown so pills stay stable, ordered (Household → Members → Unattributed),
 * omit guests, and show live window totals.
 */
export function buildSpendingParties({
  roster,
  partySeries,
  effectiveHouseholdSplit,
}: {
  roster: ReadonlyArray<{
    id: string;
    label: string;
    kind?: string;
  }>;
  partySeries: readonly PlotSeriesOut[];
  effectiveHouseholdSplit: boolean;
}): SpendingPartySummary[] {
  const totalsByKey = new Map<string, number>();
  const unresolvedSeries: PlotSeriesOut[] = [];
  for (const s of partySeries) {
    if (!s.breakdownKey || s.role === "rollup" || s.role === "other") continue;
    totalsByKey.set(s.breakdownKey, s.total ?? 0);
    if (s.role === "unresolved") unresolvedSeries.push(s);
  }

  const kindOrder = (kind: string | undefined): number =>
    kind === "household" ? 0 : kind === "member" ? 1 : 2;

  const sortedRoster = [...roster].sort((a, b) => {
    const ka = kindOrder(a.kind);
    const kb = kindOrder(b.kind);
    if (ka !== kb) return ka - kb;
    return a.label.localeCompare(b.label);
  });

  const memberCount = sortedRoster.filter(
    (item) => item.kind === "member",
  ).length;
  const out: SpendingPartySummary[] = [];
  const seenKeys = new Set<string>();
  let memberIdx = 0;

  for (const item of sortedRoster) {
    const kind: LedgerPartyKind =
      item.kind === "household" ||
      item.kind === "member" ||
      item.kind === "guest"
        ? item.kind
        : "guest";
    const totalCents = totalsByKey.get(item.id) ?? 0;
    // Guests are excluded from household summaries, charts, and attribution pills.
    if (kind === "guest") continue;
    const colorVar = resolvePartyColorVar(
      kind,
      kind === "household" ? 0 : memberIdx,
    );
    if (kind !== "household") memberIdx += 1;
    out.push({
      key: item.id,
      label: item.label,
      kind,
      colorVar,
      totalCents:
        effectiveHouseholdSplit && memberCount > 0 && kind === "household"
          ? 0
          : totalCents,
      isUnresolved: false,
    });
    seenKeys.add(item.id);
  }

  for (const s of unresolvedSeries) {
    if (!s.breakdownKey || seenKeys.has(s.breakdownKey)) continue;
    // Skip zero-spend unresolved buckets (e.g., $0 unpriced rows) so the pill
    // bar stays compact when all priced spend is attributed.
    if ((s.total ?? 0) === 0) continue;
    out.push({
      key: s.breakdownKey,
      label: seriesDisplayLabel(s),
      kind: "unattributed",
      colorVar: resolvePartyColorVar("unattributed", 0),
      totalCents: s.total ?? 0,
      isUnresolved: true,
    });
    seenKeys.add(s.breakdownKey);
  }

  return out;
}

export function describeAttributionScope({
  role,
  selectedKeys,
  parties,
  effectiveHouseholdSplit,
}: {
  role: ContributionRole;
  selectedKeys: readonly string[];
  parties: readonly SpendingPartySummary[];
  effectiveHouseholdSplit: boolean;
}): string | undefined {
  const byKey = new Map(parties.map((p) => [p.key, p.label]));
  const memberCount = parties.filter((p) => p.kind === "member").length;
  const rolePrefix = role === "funder" ? "Paid by" : "For";
  const splitPhrase =
    memberCount === 2 ? "50/50 Household split" : "even Household split";
  const splitSuffix = effectiveHouseholdSplit
    ? memberCount === 2
      ? " (incl. ½ Household)"
      : " (incl. Household share)"
    : "";

  if (selectedKeys.length === 0) {
    if (role === "funder" && effectiveHouseholdSplit) {
      return `Paid by · ${splitPhrase}`;
    }
    if (role === "funder") return "Paid by everyone";
    if (effectiveHouseholdSplit) {
      return memberCount === 2
        ? "50/50 Household split"
        : "Even Household split";
    }
    return undefined;
  }

  const names = selectedKeys.map((key) => byKey.get(key) ?? "Selected");
  return `${rolePrefix} ${names.join(" + ")}${splitSuffix}`;
}

interface PermutationPreset {
  id: string;
  label: string;
  keys: string[];
  effective?: boolean;
}

function partySelectButtonProps(onSelect: (solo: boolean) => void) {
  return {
    "aria-keyshortcuts": "Alt+Enter",
    onClick: (event: MouseEvent<HTMLButtonElement>) => onSelect(event.altKey),
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.altKey && event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat) onSelect(true);
      }
    },
  };
}

function buildPermutationPresets(
  parties: readonly SpendingPartySummary[],
): PermutationPreset[] {
  const household = parties.find((p) => p.kind === "household");
  const members = parties.filter((p) => p.kind === "member");
  const unattributed = parties.find((p) => p.isUnresolved);

  const presets: PermutationPreset[] = [
    { id: "all", label: "Everyone (All)", keys: [], effective: false },
  ];

  if (household) {
    presets.push({
      id: "household-only",
      label: `${household.label} only`,
      keys: [household.key],
      effective: false,
    });
  }

  for (const member of members) {
    presets.push({
      id: `solo-${member.key}`,
      label: `${member.label} only`,
      keys: [member.key],
      effective: false,
    });
  }

  if (household && members.length >= 2) {
    for (const member of members) {
      presets.push({
        id: `combo-${member.key}-hh`,
        label: `${member.label} + ${household.label}`,
        keys: [member.key, household.key],
        effective: false,
      });
    }
    presets.push({
      id: "personal-only",
      label: `Personal only (${members.map((m) => m.label).join(" + ")})`,
      keys: members.map((m) => m.key),
      effective: false,
    });
    for (const member of members) {
      presets.push({
        id: `effective-${member.key}`,
        label:
          members.length === 2
            ? `${member.label} effective (+ ½ ${household.label})`
            : `${member.label} effective (+ ${household.label} share)`,
        keys: [member.key],
        effective: true,
      });
    }
  }

  if (unattributed) {
    presets.push({
      id: "unattributed",
      label: `${unattributed.label} only`,
      keys: [unattributed.key],
      effective: false,
    });
  }

  return presets;
}

/**
 * Persistent Spending attribution bar: `For | Paid by` lens, multi-select party
 * permutation toggles (click toggles, Option-click solos), quick permutation
 * presets menu, and optional 50/50 Household split mode.
 */
export function SpendingAttributionBar({
  role,
  onRoleChange,
  parties,
  selectedKeys,
  onSelectedKeysChange,
  effectiveHouseholdSplit,
  onEffectiveChange,
}: {
  role: ContributionRole;
  onRoleChange: (next: ContributionRole) => void;
  parties: readonly SpendingPartySummary[];
  selectedKeys: readonly string[];
  onSelectedKeysChange: (next: string[], nextEffective?: boolean) => void;
  effectiveHouseholdSplit: boolean;
  onEffectiveChange: (next: boolean) => void;
}) {
  const memberCount = parties.filter((p) => p.kind === "member").length;
  const hasHouseholdAndMembers =
    parties.some((p) => p.kind === "household") && memberCount >= 2;
  const selectedSet = new Set(selectedKeys);
  const isAll = selectedKeys.length === 0;
  const presets = buildPermutationPresets(parties);

  const handlePartyClick = (party: SpendingPartySummary, solo: boolean) => {
    if (effectiveHouseholdSplit && party.kind === "household") {
      // Clicking Household while split mode is active switches back to raw attribution soloing Household.
      onSelectedKeysChange([party.key], false);
      return;
    }
    if (solo || isAll) {
      onSelectedKeysChange([party.key]);
      return;
    }
    const next = new Set(selectedKeys);
    if (next.has(party.key)) {
      next.delete(party.key);
    } else {
      next.add(party.key);
    }
    const selectableCount = parties.filter(
      (p) =>
        !(effectiveHouseholdSplit && memberCount > 0 && p.kind === "household"),
    ).length;
    if (next.size === 0 || next.size >= selectableCount) {
      onSelectedKeysChange([]);
    } else {
      onSelectedKeysChange([...next]);
    }
  };

  return (
    <section
      aria-label="Spending attribution filters"
      className="flex flex-wrap items-center justify-between gap-2 rounded-sheet border border-border bg-sheet px-3 py-2"
    >
      <Row gap="xs" align="center" className="flex-wrap">
        <Picker
          mode="segmented"
          compact
          label="Attribution lens"
          value={role}
          onValueChange={(val) => {
            if (val === "beneficiary" || val === "funder") onRoleChange(val);
          }}
          options={[
            { value: "beneficiary", label: "For" },
            { value: "funder", label: "Paid by" },
          ]}
        />

        <button
          type="button"
          onClick={() => onSelectedKeysChange([])}
          aria-pressed={isAll}
          className={cn(
            "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:min-h-11",
            isAll
              ? "border-foreground-strong bg-foreground-strong text-background"
              : "border-border bg-sheet text-muted-foreground hover:bg-fill-1 hover:text-foreground",
          )}
        >
          All
        </button>

        {parties.map((party) => {
          const isSplitHousehold =
            effectiveHouseholdSplit &&
            memberCount > 0 &&
            party.kind === "household";
          const active = !isAll && selectedSet.has(party.key);
          return (
            <button
              key={party.key}
              type="button"
              aria-pressed={active}
              {...partySelectButtonProps((solo) =>
                handlePartyClick(party, solo),
              )}
              title={
                isSplitHousehold
                  ? `${party.label} is split evenly across members · click to return to raw ${party.label}`
                  : isAll
                    ? `Click to focus ${party.label} · click additional parties to combine`
                    : `Click to toggle ${party.label} · Option-click or Alt+Enter to solo`
              }
              className={cn(
                "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:min-h-11",
                active
                  ? "border-foreground-strong bg-fill-2 text-foreground-strong"
                  : "border-border bg-sheet text-foreground hover:bg-fill-1",
                isSplitHousehold && "border-dashed opacity-55",
              )}
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: party.colorVar }}
              />
              <span>{party.label}</span>
              {!isSplitHousehold ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatPlotValue(party.totalCents, "currency_cents", true)}
                </span>
              ) : (
                <span className="text-2xs text-muted-foreground">
                  {memberCount === 2 ? "50/50" : "split"}
                </span>
              )}
            </button>
          );
        })}

        {presets.length > 2 ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost"
                  mobileSize="compact"
                  className="min-h-7 gap-1 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
                >
                  <span>Permutations</span>
                  <ChevronDownIcon className="size-3" aria-hidden="true" />
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              {presets.map((preset, index) => (
                <div key={preset.id}>
                  {index === 1 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem
                    onClick={() =>
                      onSelectedKeysChange(preset.keys, preset.effective)
                    }
                  >
                    {preset.label}
                  </DropdownMenuItem>
                </div>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </Row>

      {hasHouseholdAndMembers ? (
        <button
          type="button"
          aria-pressed={effectiveHouseholdSplit}
          onClick={() => onEffectiveChange(!effectiveHouseholdSplit)}
          title="Split Household attribution evenly across active household members to see effective personal cost"
          className={cn(
            "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:min-h-11",
            effectiveHouseholdSplit
              ? "border-primary bg-link-surface text-link"
              : "border-border bg-well text-muted-foreground hover:bg-fill-2 hover:text-foreground",
          )}
        >
          <span>
            {memberCount === 2
              ? "Split Household 50/50"
              : "Split Household evenly"}
          </span>
        </button>
      ) : null}
    </section>
  );
}

/**
 * Compact proportional attribution ribbon rendered under the headline:
 * visualizes the Household / member split at a glance and lets clicks filter.
 */
export function SpendingAttributionRibbon({
  parties,
  selectedKeys,
  effectiveHouseholdSplit,
  onSelectParty,
}: {
  parties: readonly SpendingPartySummary[];
  selectedKeys: readonly string[];
  effectiveHouseholdSplit: boolean;
  onSelectParty: (party: SpendingPartySummary, solo: boolean) => void;
}) {
  const memberCount = parties.filter((p) => p.kind === "member").length;
  const visible = parties.filter(
    (p) =>
      !(effectiveHouseholdSplit && memberCount > 0 && p.kind === "household") &&
      p.totalCents > 0,
  );
  const selectedSet = new Set(selectedKeys);
  const isAll = selectedKeys.length === 0;
  const activePositive = visible.filter((p) => isAll || selectedSet.has(p.key));
  const denominator = activePositive.reduce((sum, p) => sum + p.totalCents, 0);

  if (visible.length < 2 || denominator <= 0) return null;

  return (
    <div className="space-y-1.5">
      <figure
        aria-label={activePositive
          .map(
            (p) =>
              `${p.label} ${formatPercent(p.totalCents / denominator, { maximumFractionDigits: 1 })}`,
          )
          .join(", ")}
        className="m-0 flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-well"
      >
        {activePositive.map((party) => {
          const share = party.totalCents / denominator;
          const segmentLabel = `${party.label}: ${formatPlotValue(party.totalCents, "currency_cents")} (${formatPercent(share, { maximumFractionDigits: 1 })})`;
          return (
            <button
              key={party.key}
              type="button"
              {...partySelectButtonProps((solo) => onSelectParty(party, solo))}
              aria-label={segmentLabel}
              title={segmentLabel}
              className="h-full transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              style={{
                width: `${Math.max(1.5, share * 100)}%`,
                backgroundColor: party.colorVar,
              }}
            />
          );
        })}
      </figure>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {visible.map((party) => {
          const active = isAll || selectedSet.has(party.key);
          const share =
            active && denominator > 0 ? party.totalCents / denominator : null;
          return (
            <button
              key={party.key}
              type="button"
              {...partySelectButtonProps((solo) => onSelectParty(party, solo))}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-xs transition-opacity hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                !active && "opacity-45",
              )}
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: party.colorVar }}
              />
              <span className="font-medium text-foreground-strong">
                {party.label}
              </span>
              <span className="font-mono text-foreground tabular-nums">
                {formatPlotValue(party.totalCents, "currency_cents")}
              </span>
              {share !== null ? (
                <span className="font-mono text-muted-foreground tabular-nums">
                  {formatPercent(share, { maximumFractionDigits: 1 })}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
