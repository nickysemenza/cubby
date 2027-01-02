import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphOutput,
  FieldExplanationOutput,
  ProvenanceFactRow,
} from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  contributionOf,
  type ExplainedCheck,
} from "~/entity/display/quality-segments";
import { useQualityAssessment } from "~/entity/entity-detail/record-quality";
import { ImageChainPopover } from "~/entity/fields/explanation/image-chain";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import { peekEntityMetadata } from "~/entity/metadata";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { AllocationBar } from "~/ui/data-ink/allocation-bar";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import {
  PRECEDENCE_LAYERS,
  PRECEDENCE_ORDER,
  type PrecedenceLayer,
} from "~/ui/machinery/precedence-layers";
import {
  ContributionLedger,
  ContributionRow,
  formatPoints,
  LayerTag,
} from "~/ui/machinery/score-contribution";
import { SourceStack } from "~/ui/machinery/source-stack";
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
  /**
   * The live exception state of each check, when the explanation carries it:
   * a published breakdown can lag a just-recorded or cleared exception.
   * Undefined means the breakdown itself is current.
   */
  currentControls: FieldExplanationOutput["currentQualityControls"];
};

const SHARE_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
];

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
  // Exception actions follow the live check, never the cached breakdown,
  // so a just-recorded exception keeps Reopen and never offers Exempt again.
  const current =
    model.currentControls === undefined
      ? check
      : model.currentControls.find((item) => item.check === check.check);
  return (
    <div
      data-check-controls={check.check}
      className="grid gap-1.5 rounded-well border border-border bg-sheet px-2.5 py-2"
    >
      {check.state === "gap" ? (
        <p className="text-muted-foreground">{check.description}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {anchor ? (
          <a className="text-link hover:underline" href={`#${anchor}`}>
            Fix
          </a>
        ) : null}
        {current ? (
          <ExceptionControls
            entityId={model.id}
            check={current}
            counts={model.breakdown ?? undefined}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The fact's candidates top layer first: who decides and who falls through. */
function Waterfall({
  model,
  fact,
}: {
  model: CompositionModel;
  fact: ProvenanceFactRow;
}) {
  const peeled = model.peeled;
  const { effectiveCandidate } = resolvePeeledFact(fact, peeled);
  const ordered = fact.candidates.toSorted(
    (a, b) =>
      PRECEDENCE_LAYERS[precedenceLayerOf(a)].rank -
      PRECEDENCE_LAYERS[precedenceLayerOf(b)].rank,
  );
  return (
    <div data-fact-drilldown={fact.id} className="grid gap-1.5">
      {fact.whyField === "imageChain" ? (
        <ImageChainPopover entity={model.entity} id={model.id}>
          <span className="text-xs font-medium text-link hover:underline">
            Inspect image chain
          </span>
        </ImageChainPopover>
      ) : fact.whyField ? (
        <span
          data-fact-why={fact.whyField}
          className="inline-flex items-center gap-1 text-muted-foreground"
        >
          Why this value
          <WhyValue
            entity={model.entity}
            id={model.id}
            field={fact.whyField}
            label={fact.label}
          />
        </span>
      ) : null}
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
                  → <ShortcodeProse>{candidate.value}</ShortcodeProse>
                </span>
              </span>
            ),
            children:
              candidate.reason || candidate.evidenceRef ? (
                <span className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                  {candidate.reason ? (
                    <ShortcodeProse>{candidate.reason}</ShortcodeProse>
                  ) : null}
                  {candidate.evidenceRef ? (
                    <span data-evidence-ref={candidate.evidenceRef}>
                      Evidence{" "}
                      <ShortcodeProse>{candidate.evidenceRef}</ShortcodeProse>
                    </span>
                  ) : null}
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
  note?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const fieldIcon = fact.whyField
    ? peekEntityMetadata(queryClient, model.entity)?.fields.fields.find(
        (field) => field.key === fact.whyField,
      )?.icon
    : undefined;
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
      label={
        <span data-fact-row={fact.id}>
          {fieldIcon ? (
            <AttributeIcon
              name={fieldIcon}
              className="mr-1.5 inline-block align-[-2px]"
            />
          ) : null}
          {fact.label}
        </span>
      }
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
            {resolved.effectiveValue ? (
              <ShortcodeProse>{resolved.effectiveValue}</ShortcodeProse>
            ) : (
              "Not recorded"
            )}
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
      <Waterfall model={model} fact={fact} />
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
  omitConstantChain = false,
}: {
  model: CompositionModel;
  check: ExplainedCheck;
  expanded: boolean;
  onToggle: () => void;
  highlighted?: boolean;
  dimmed?: boolean;
  omitConstantChain?: boolean;
}) {
  return (
    <ContributionRow
      rowKey={check.check}
      label={<span data-check-row={check.check}>{check.label}</span>}
      sublabel={check.weight > 0 ? check.facet : "diagnostic"}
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
        omitConstantChain ? undefined : (
          <>
            <LayerTag layer="derived" />
            <span className="text-muted-foreground">Quality rule</span>
          </>
        )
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

function RolesSummary({ model }: { model: CompositionModel }) {
  const graph = model.graph;
  if (!graph || graph.roles.length === 0) return null;
  return (
    <div className="@container/roles min-w-0">
      <dl
        data-provenance-roles
        className="grid gap-x-4 gap-y-1 text-xs @md/roles:grid-cols-2"
      >
        {graph.roles.map((role) => (
          <div key={role.role} className="flex min-w-0 items-baseline gap-2">
            <dt className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
              {role.label}
              {role.whyField ? (
                <WhyValue
                  entity={model.entity}
                  id={model.id}
                  field={role.whyField}
                  label={role.label}
                />
              ) : null}
            </dt>
            <dd className="flex min-w-0 flex-wrap items-baseline gap-1.5">
              <span className="font-medium text-foreground">
                <ShortcodeProse>{role.summary}</ShortcodeProse>
              </span>
              <LayerTag
                layer={precedenceLayerOf({
                  layerKey: role.layerKey,
                  entityRef: role.sourceRef,
                })}
              />
              {role.sourceLabel ? (
                <span
                  className="truncate text-2xs text-muted-foreground"
                  title={role.sourceLabel}
                >
                  <SourceName
                    label={role.sourceLabel}
                    entityRef={role.sourceRef}
                  />
                </span>
              ) : null}
              {role.shares.length > 0 ? (
                <div
                  data-role-shares={role.role}
                  className="w-full space-y-1 pt-0.5"
                >
                  <AllocationBar
                    className="h-1.5"
                    scale={Math.max(
                      100,
                      role.shares.reduce(
                        (sum, share) => sum + Math.max(0, share.sharePercent),
                        0,
                      ),
                    )}
                    segments={role.shares.map((share, index) => ({
                      id: share.partyRef?.entityId ?? share.partyName,
                      value: share.sharePercent,
                      color: SHARE_COLORS[index % SHARE_COLORS.length]!,
                    }))}
                  />
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
                    {role.shares.map((share, index) => (
                      <span
                        key={share.partyRef?.entityId ?? share.partyName}
                        className="inline-flex items-center gap-1"
                      >
                        <ChartSwatch
                          color={SHARE_COLORS[index % SHARE_COLORS.length]!}
                        />
                        <span>
                          {share.partyName} {share.sharePercent}%
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </div>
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
  const checksOnly = facts.length === 0 && loose.length > 0;
  const totalCounted = model.counts.passed + model.counts.missing;
  const earnedScore =
    totalCounted > 0
      ? Math.round((model.counts.passed / totalCounted) * 100)
      : null;
  return (
    <div data-lens-body="overview" className="grid gap-3">
      <RolesSummary model={model} />
      <ContributionLedger
        label="Record composition"
        summary={
          checksOnly ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="tabular-nums">
                  {countLabel(loose.length, "check")}
                </span>
                <span aria-hidden>·</span>
                <LayerTag layer="derived" />
              </span>
              {earnedScore !== null ? (
                <span className="font-mono font-medium text-foreground tabular-nums">
                  {earnedScore}/100
                </span>
              ) : null}
            </>
          ) : undefined
        }
      >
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
            omitConstantChain={checksOnly}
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
    <div data-lens-body="layers" className="@container/layers grid gap-3">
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
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-well border border-border bg-sheet px-2.5 py-1.5 text-xs @lg/layers:grid-cols-[10rem_minmax(0,1fr)_auto]",
                isPeeled && "border-dashed bg-well/50 opacity-60",
                empty && "opacity-60",
              )}
            >
              <LayerTag layer={layer} full peeled={isPeeled} />
              <span className="col-span-2 row-start-2 text-2xs text-muted-foreground tabular-nums @lg/layers:col-span-1 @lg/layers:col-start-2 @lg/layers:row-start-1 @lg/layers:text-xs">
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
  const sources = sourcesOf(graph, model.peeled);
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
      className="@container/sources grid gap-3 @3xl/sources:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] @3xl/sources:items-start"
    >
      <ul aria-label="Contributing sources" className="grid gap-1.5">
        {sources.map((source) => {
          const isActive = selected === source.id;
          const points = earned(source);
          return (
            <li
              key={source.id}
              data-source-card={source.id}
              className={cn(
                "grid gap-1 rounded-well border border-border bg-sheet px-2.5 py-2 text-xs",
                isActive && "bg-row-current",
              )}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <LayerTag
                  layer={source.layer}
                  peeled={model.peeled.has(source.layer)}
                />
                <SourceName label={source.label} entityRef={source.entityRef} />
              </span>
              {source.detail ? (
                <span
                  className="truncate text-2xs text-muted-foreground"
                  title={source.detail}
                >
                  <ShortcodeProse>{source.detail}</ShortcodeProse>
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
                active && (supplies || shadows) ? (
                  <>
                    {supplies ? "Supplied by " : "Shadowed: "}
                    <SourceName
                      label={active.label}
                      entityRef={active.entityRef}
                    />
                    {supplies ? null : " stands below the winner"}
                  </>
                ) : undefined
              }
            />
          );
        })}
      </ContributionLedger>
    </div>
  );
}
