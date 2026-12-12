import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphOutput,
  FieldExplanationOutput,
  ProvenanceFactRow,
} from "@cubby/schemas/field-explanation";
import { cn } from "cn";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  contributionOf,
  type ExplainedCheck,
} from "~/entity/display/quality-segments";
import { useQualityAssessment } from "~/entity/entity-detail/record-quality";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import {
  PRECEDENCE_LAYERS,
  PRECEDENCE_ORDER,
  type PrecedenceLayer,
} from "~/ui/machinery/precedence-layers";
import {
  ContributionLedger,
  ContributionPoints,
  ContributionRow,
  formatPoints,
  LayerTag,
} from "~/ui/machinery/score-contribution";
import { SourceStack } from "~/ui/machinery/source-stack";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import {
  checksForFact,
  factContribution,
  precedenceLayerOf,
  resolvePeeledFact,
  sourcesOf,
  type ProvenanceSource,
} from "./provenance-helpers";

export type CompositionModel = {
  entity: Entity;
  id: string;
  graph: EntityProvenanceGraphOutput | null;
  checks: readonly ExplainedCheck[];
  counts: { passed: number; missing: number };
  /** A check picked from the score bar. */
  focus: string | null;
  /** The bar's grouped passing run was picked. */
  focusPassed: boolean;
  peeled: ReadonlySet<PrecedenceLayer>;
  onTogglePeel: (layer: PrecedenceLayer) => void;
  onRestoreAll: () => void;
  breakdown: NonNullable<FieldExplanationOutput["qualityBreakdown"]> | null;
};

const checkRank = (check: ExplainedCheck) =>
  check.state === "gap"
    ? check.kind === "defect"
      ? 0
      : 1
    : check.state === "excepted"
      ? 2
      : 3;

/** Checks no loaded fact carries, worth a row of their own. */
function looseChecks(model: CompositionModel) {
  const placed = new Set(
    (model.graph?.facts ?? []).flatMap((fact) =>
      checksForFact(fact, model.checks).map((check) => check.check),
    ),
  );
  return (
    model.checks
      .filter((check) => !placed.has(check.check))
      // A satisfied diagnostic stays quiet; an open one still shows.
      .filter((check) => check.weight > 0 || check.state !== "satisfied")
      .toSorted((a, b) => checkRank(a) - checkRank(b))
  );
}

function SourceName({
  label,
  entityRef,
}: {
  label: string;
  entityRef: ProvenanceSource["entityRef"];
}) {
  return entityRef ? (
    <EntityRefLink
      entity={entityRef.entityKind}
      id={entityRef.entityId}
      name={label}
    />
  ) : (
    <span className="text-foreground">{label}</span>
  );
}

/** The accept / clear / fix controls of one check, inline under its row. */
function CheckControls({
  model,
  check,
}: {
  model: CompositionModel;
  check: ExplainedCheck;
}) {
  const assessment = useQualityAssessment();
  const anchor =
    assessment && check.state === "gap" ? assessment.anchor(check) : null;
  return (
    <div
      data-check-controls={check.check}
      className="grid gap-1 rounded-sm border border-border bg-card px-2 py-1.5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">{check.label}</span>
        <span className="flex items-baseline gap-2">
          <Badge
            variant={
              check.state === "gap"
                ? check.kind === "defect"
                  ? "destructive"
                  : "warning"
                : check.state === "excepted"
                  ? "secondary"
                  : "positive"
            }
          >
            {check.stateLabel}
          </Badge>
          <ContributionPoints {...contributionOf(check, model.counts)} />
        </span>
      </div>
      {check.state === "gap" ? (
        <p className="text-muted-foreground">{check.description}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {anchor ? (
          <a className="text-link hover:underline" href={`#${anchor}`}>
            Fix
          </a>
        ) : null}
        <ExceptionControls
          entityId={model.id}
          check={check}
          counts={model.breakdown ?? undefined}
        />
      </div>
    </div>
  );
}

/** The fact's candidates top layer first: who decides and who falls through. */
function Waterfall({
  fact,
  peeled,
}: {
  fact: ProvenanceFactRow;
  peeled: ReadonlySet<PrecedenceLayer>;
}) {
  const { effectiveCandidate } = resolvePeeledFact(fact, peeled);
  const ordered = fact.candidates.toSorted(
    (a, b) =>
      PRECEDENCE_LAYERS[precedenceLayerOf(a)].rank -
      PRECEDENCE_LAYERS[precedenceLayerOf(b)].rank,
  );
  return (
    <div data-fact-drilldown={fact.id}>
      <SourceStack
        label={`${fact.label} sources`}
        rows={ordered.map((candidate) => {
          const layer = precedenceLayerOf(candidate);
          const isPeeled = peeled.has(layer);
          const deciding = effectiveCandidate?.id === candidate.id;
          return {
            key: candidate.id,
            status: isPeeled
              ? "skipped"
              : deciding
                ? "deciding"
                : candidate.status === "blocked"
                  ? "blocked"
                  : candidate.status === "unset"
                    ? "gap"
                    : "skipped",
            statusLabel: isPeeled
              ? "Peeled"
              : deciding
                ? "Active"
                : candidate.status === "blocked"
                  ? "Blocked"
                  : candidate.status === "unset"
                    ? "Unset"
                    : "Shadowed",
            title: (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <LayerTag layer={layer} peeled={isPeeled} />
                <SourceName
                  label={candidate.sourceLabel}
                  entityRef={candidate.entityRef}
                />
                <span className="text-muted-foreground">
                  → {candidate.value}
                </span>
              </span>
            ),
            children: candidate.reason ? (
              <span className="text-2xs text-muted-foreground">
                {candidate.reason}
              </span>
            ) : undefined,
          };
        })}
      />
    </div>
  );
}

function FactRow({
  model,
  fact,
  expanded,
  onToggle,
  highlighted = false,
  dimmed = false,
  note,
}: {
  model: CompositionModel;
  fact: ProvenanceFactRow;
  expanded: boolean;
  onToggle: () => void;
  highlighted?: boolean;
  dimmed?: boolean;
  note?: string;
}) {
  const resolved = resolvePeeledFact(fact, model.peeled);
  const checks = checksForFact(fact, model.checks);
  const winner = resolved.effectiveCandidate;
  const shadowed = fact.candidates.filter(
    (candidate) =>
      candidate.id !== winner?.id &&
      candidate.status !== "unset" &&
      candidate.status !== "blocked",
  );
  return (
    <ContributionRow
      rowKey={fact.id}
      label={<span data-fact-row={fact.id}>{fact.label}</span>}
      sublabel={
        note ??
        (checks.length > 0
          ? checks.map((check) => check.label).join(" · ")
          : undefined)
      }
      value={
        <span className="flex flex-col gap-0.5">
          <span
            data-fact-effective-value={fact.id}
            className={cn(
              resolved.effectiveValue
                ? "font-medium"
                : "text-muted-foreground italic",
            )}
          >
            {resolved.effectiveValue ?? "Not recorded"}
          </span>
          {resolved.changedByPeel ? (
            <span
              data-peeled-fallback={fact.id}
              className="text-2xs text-warning-ink"
            >
              ↳ Peeled fallback
            </span>
          ) : null}
        </span>
      }
      chain={
        <>
          {winner ? (
            <>
              <LayerTag layer={precedenceLayerOf(winner)} />
              <SourceName
                label={winner.sourceLabel}
                entityRef={winner.entityRef}
              />
            </>
          ) : (
            <span className="text-muted-foreground">No source</span>
          )}
          {shadowed.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
              over
              {shadowed.map((candidate) => (
                <LayerTag
                  key={candidate.id}
                  layer={precedenceLayerOf(candidate)}
                  peeled={model.peeled.has(precedenceLayerOf(candidate))}
                />
              ))}
            </span>
          ) : null}
        </>
      }
      contribution={factContribution(checks, model.counts)}
      expanded={expanded}
      onToggle={onToggle}
      highlighted={highlighted}
      dimmed={dimmed}
    >
      <Waterfall fact={fact} peeled={model.peeled} />
      {checks.map((check) => (
        <CheckControls key={check.check} model={model} check={check} />
      ))}
    </ContributionRow>
  );
}

function CheckRow({
  model,
  check,
  expanded,
  onToggle,
  highlighted = false,
  dimmed = false,
}: {
  model: CompositionModel;
  check: ExplainedCheck;
  expanded: boolean;
  onToggle: () => void;
  highlighted?: boolean;
  dimmed?: boolean;
}) {
  return (
    <ContributionRow
      rowKey={check.check}
      label={<span data-check-row={check.check}>{check.label}</span>}
      sublabel={check.weight > 0 ? check.facet : "Diagnostic · outside score"}
      value={
        <span
          className={cn(
            check.state === "gap"
              ? check.kind === "defect"
                ? "text-destructive"
                : "text-warning-ink"
              : check.state === "excepted"
                ? "text-muted-foreground"
                : "text-positive",
          )}
        >
          {check.stateLabel}
        </span>
      }
      chain={
        <>
          <LayerTag layer="derived" />
          <span className="text-muted-foreground">Quality rule</span>
        </>
      }
      contribution={contributionOf(check, model.counts)}
      expanded={expanded}
      onToggle={onToggle}
      highlighted={highlighted}
      dimmed={dimmed}
    >
      <CheckControls model={model} check={check} />
    </ContributionRow>
  );
}

/** Which row the score bar's pick lands on: the check's fact, or the check. */
function focusRow(model: CompositionModel): string | null {
  if (!model.focus) return null;
  const fact = model.graph?.facts.find((item) =>
    checksForFact(item, model.checks).some(
      (check) => check.check === model.focus,
    ),
  );
  return fact?.id ?? model.focus;
}

function useExpansion(model: CompositionModel) {
  const [expanded, setExpanded] = useState<string | null>(() =>
    focusRow(model),
  );
  const [lastFocus, setLastFocus] = useState(model.focus);
  // A new bar pick opens the row it lands on.
  if (lastFocus !== model.focus) {
    setLastFocus(model.focus);
    setExpanded(focusRow(model));
  }
  return {
    expanded,
    toggle: (key: string) =>
      setExpanded((current) => (current === key ? null : key)),
  };
}

function RolesSummary({ graph }: { graph: EntityProvenanceGraphOutput }) {
  if (graph.roles.length === 0) return null;
  return (
    <dl
      data-provenance-roles
      className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2"
    >
      {graph.roles.map((role) => (
        <div key={role.role} className="flex min-w-0 items-baseline gap-2">
          <dt className="shrink-0 text-muted-foreground">{role.label}</dt>
          <dd className="flex min-w-0 flex-wrap items-baseline gap-1.5">
            <span className="font-medium text-foreground">{role.summary}</span>
            <LayerTag
              layer={precedenceLayerOf({
                layerKey: role.layerKey,
                entityRef: role.sourceRef,
              })}
            />
            {role.sourceLabel ? (
              <span className="truncate text-2xs text-muted-foreground">
                <SourceName
                  label={role.sourceLabel}
                  entityRef={role.sourceRef}
                />
              </span>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Calm summary: every effective value and check with its points. */
export function OverviewLens({ model }: { model: CompositionModel }) {
  const { expanded, toggle } = useExpansion(model);
  const target = focusRow(model);
  const loose = looseChecks(model);
  const facts = model.graph?.facts ?? [];
  const passing = (check: ExplainedCheck) =>
    check.state === "satisfied" && check.weight > 0;
  const factPasses = (fact: ProvenanceFactRow) =>
    checksForFact(fact, model.checks).some(passing);
  if (facts.length === 0 && loose.length === 0)
    return (
      <p className="text-xs text-muted-foreground">
        No facts or checks to show.
      </p>
    );
  return (
    <div data-lens-body="overview" className="grid gap-3">
      {model.graph ? <RolesSummary graph={model.graph} /> : null}
      <ContributionLedger label="Record composition">
        {facts.map((fact) => (
          <FactRow
            key={fact.id}
            model={model}
            fact={fact}
            expanded={expanded === fact.id}
            onToggle={() => toggle(fact.id)}
            highlighted={
              target === fact.id || (model.focusPassed && factPasses(fact))
            }
          />
        ))}
        {loose.map((check) => (
          <CheckRow
            key={check.check}
            model={model}
            check={check}
            expanded={expanded === check.check}
            onToggle={() => toggle(check.check)}
            highlighted={
              target === check.check || (model.focusPassed && passing(check))
            }
          />
        ))}
      </ContributionLedger>
    </div>
  );
}

/** The L1–L5 precedence cake; peeling a band cascades its fallbacks below. */
export function ByLayerLens({ model }: { model: CompositionModel }) {
  const { expanded, toggle } = useExpansion(model);
  const facts = model.graph?.facts ?? [];
  const bands = PRECEDENCE_ORDER.map((layer) => {
    let decides = 0;
    let stands = 0;
    for (const fact of facts) {
      const effective = resolvePeeledFact(
        fact,
        model.peeled,
      ).effectiveCandidate;
      for (const candidate of fact.candidates) {
        if (precedenceLayerOf(candidate) !== layer) continue;
        if (candidate.status === "unset") continue;
        if (effective?.id === candidate.id) decides++;
        else stands++;
      }
    }
    return { layer, decides, stands };
  });
  return (
    <div data-lens-body="layers" className="grid gap-3">
      <div className="grid gap-1.5" aria-label="Precedence layers">
        {bands.map(({ layer, decides, stands }) => {
          const visual = PRECEDENCE_LAYERS[layer];
          const isPeeled = model.peeled.has(layer);
          const empty = decides + stands === 0 && !isPeeled;
          return (
            <div
              key={layer}
              data-layer-band={layer}
              data-peeled={isPeeled || undefined}
              style={{ borderLeftColor: visual.ink }}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-sm border border-l-[3px] border-border bg-card px-2.5 py-1.5 text-xs sm:grid-cols-[10rem_minmax(0,1fr)_auto]",
                isPeeled && "border-dashed bg-muted/40 opacity-60",
                empty && "opacity-60",
              )}
            >
              <LayerTag layer={layer} full peeled={isPeeled} />
              <span className="col-span-2 row-start-2 text-muted-foreground tabular-nums sm:col-span-1 sm:col-start-2 sm:row-start-1">
                {isPeeled
                  ? "Peeled · lower layers decide"
                  : `Decides ${decides} · shadowed ${stands}`}
              </span>
              <Button
                size="xs"
                variant={isPeeled ? "default" : "outline"}
                aria-pressed={isPeeled}
                data-layer-peel={layer}
                disabled={empty}
                onClick={() => model.onTogglePeel(layer)}
              >
                {isPeeled ? "Restore" : "Peel"}
                <span className="sr-only"> {visual.name}</span>
              </Button>
            </div>
          );
        })}
        {model.peeled.size > 0 ? (
          <div className="flex justify-end">
            <Button size="xs" variant="ghost" onClick={model.onRestoreAll}>
              Restore all layers
            </Button>
          </div>
        ) : null}
      </div>
      <ContributionLedger label="Facts after peeling">
        {facts.map((fact) => (
          <FactRow
            key={fact.id}
            model={model}
            fact={fact}
            expanded={expanded === fact.id}
            onToggle={() => toggle(fact.id)}
          />
        ))}
      </ContributionLedger>
    </div>
  );
}

/** Each source beside the fields and checks it supplies or shadows. */
export function BySourceLens({ model }: { model: CompositionModel }) {
  const { expanded, toggle } = useExpansion(model);
  const [selected, setSelected] = useState<string | null>(null);
  const graph = model.graph;
  if (!graph) return null;
  const sources = sourcesOf(graph);
  const earned = (source: ProvenanceSource) =>
    graph.facts
      .filter((fact) => source.supplies.has(fact.id))
      .flatMap((fact) => checksForFact(fact, model.checks))
      .map((check) => contributionOf(check, model.counts))
      .filter((part) => part.state === "pass")
      .reduce((sum, part) => sum + part.points, 0);
  const active = sources.find((source) => source.id === selected) ?? null;
  return (
    <div
      data-lens-body="sources"
      className="grid gap-3 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] lg:items-start"
    >
      <ul aria-label="Contributing sources" className="grid gap-1.5">
        {sources.map((source) => {
          const visual = PRECEDENCE_LAYERS[source.layer];
          const isActive = selected === source.id;
          const points = earned(source);
          return (
            <li
              key={source.id}
              data-source-card={source.id}
              style={{ borderLeftColor: visual.ink }}
              className={cn(
                "grid gap-1 rounded-sm border border-l-[3px] border-border bg-card px-2.5 py-2 text-xs",
                isActive && "bg-row-current",
              )}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <LayerTag layer={source.layer} />
                <SourceName label={source.label} entityRef={source.entityRef} />
              </span>
              {source.detail ? (
                <span className="truncate text-2xs text-muted-foreground">
                  {source.detail}
                </span>
              ) : null}
              <button
                type="button"
                aria-pressed={isActive}
                data-source-select={source.id}
                onClick={() => setSelected(isActive ? null : source.id)}
                className="flex items-baseline justify-between gap-2 rounded-sm text-left text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className="tabular-nums">
                  Supplies {source.supplies.size} · shadows{" "}
                  {source.shadows.size}
                </span>
                <span
                  className={cn(
                    "font-mono font-semibold tabular-nums",
                    points > 0 ? "text-positive" : "text-muted-foreground",
                  )}
                >
                  +{formatPoints(points)} pts
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <ContributionLedger label="Fields by source">
        {graph.facts.map((fact) => {
          const supplies = active?.supplies.has(fact.id) ?? false;
          const shadows = active?.shadows.has(fact.id) ?? false;
          return (
            <FactRow
              key={fact.id}
              model={model}
              fact={fact}
              expanded={expanded === fact.id}
              onToggle={() => toggle(fact.id)}
              highlighted={supplies}
              dimmed={active !== null && !supplies && !shadows}
              note={
                supplies
                  ? `Supplied by ${active?.label}`
                  : shadows
                    ? `Shadowed: ${active?.label} stands below the winner`
                    : undefined
              }
            />
          );
        })}
      </ContributionLedger>
    </div>
  );
}

/**
 * A record's checks alone on the shared ledger (no provenance graph): the
 * list's inline Quality drawer draws the same rows as the detail Overview.
 */
export function QualityBreakdownLedger({
  entity,
  id,
  breakdown,
}: {
  entity: Entity;
  id: string;
  breakdown: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
}) {
  return (
    <OverviewLens
      model={{
        entity,
        id,
        graph: null,
        checks: breakdown.checks,
        counts: { passed: breakdown.passed, missing: breakdown.missing },
        focus: null,
        focusPassed: false,
        peeled: new Set(),
        onTogglePeel: () => {},
        onRestoreAll: () => {},
        breakdown,
      }}
    />
  );
}
