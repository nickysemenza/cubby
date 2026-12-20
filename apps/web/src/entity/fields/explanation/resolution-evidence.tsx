import { entitySchema, type Entity } from "@cubby/schemas/entity";
import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import type {
  FieldDecisionStep,
  FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import {
  ReportRefLink,
  ReportTimeDisplay,
} from "~/entity/entity-detail/records-ledger";
import { useEntityMetadata } from "~/entity/metadata";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";

import {
  ExplanationEntityLink,
  humanizeExplanationToken,
  ReadableExplanationValue,
  sectionLabelClassName,
  type ExplanationSource,
  type ExplanationValue,
} from "./explanation-primitives";

type Evidence = NonNullable<FieldExplanationOutput["resolutionEvidence"]>;
type Chain = Evidence["chain"];
type SourceRef = {
  entityKind: Entity;
  entityId: string;
  name?: string | null;
};

type LedgerRowStatus = FieldDecisionStep["effect"] | "skipped";

export type RenderFieldWhy = (props: {
  entity: Entity;
  id: string;
  field: string;
  label: string;
}) => ReactNode;

const TONE_TEXT = {
  positive: "text-positive",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
} as const;

const BADGE_VARIANT = {
  positive: "positive",
  warning: "warning",
  destructive: "destructive",
  muted: "outline",
} as const;

const observationRecord = z.record(z.string(), z.json());

/** Build stable occurrence-suffixed keys without using raw array indices. */
function uniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string) {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

/**
 * Derive a row's display status strictly from the server's `step.effect` or
 * `row.state`. `fallback` is never a winner; clients never rerun precedence.
 */
function rowStatusOf(
  step: FieldDecisionStep | undefined,
  row: ReportRecordRow,
): LedgerRowStatus {
  if (step) return step.effect;
  // A report badge can describe progress or a warning. Only the resolver
  // can identify a winning source.
  return row.state?.kind === "skipped" || row.state?.kind === "not_reached"
    ? "skipped"
    : "context";
}

const statusLabels: Record<LedgerRowStatus, string | null> = {
  used: "Used",
  blocked: "Blocked",
  fallback: "Continue",
  overridden: "Overridden",
  skipped: "Skipped",
  context: null,
};

function observationName(observation: ExplanationSource): string | null {
  const parsed = observationRecord.safeParse(observation.value);
  if (!parsed.success) return null;
  const name = z.string().safeParse(parsed.data.name);
  return name.success && name.data.trim().length > 0 ? name.data : null;
}

function observationFacts(observation: ExplanationSource): ExplanationValue {
  const parsed = observationRecord.safeParse(observation.value);
  if (!parsed.success || !observation.entity) return observation.value;
  return Object.fromEntries(
    Object.entries(parsed.data).filter(
      ([key, value]) =>
        key !== "name" && !(value === observation.entity?.entityId),
    ),
  );
}

function isTrivialDuplicateObservation(
  observation: ExplanationSource,
  row: ReportRecordRow,
): boolean {
  if (observation.fields && observation.fields.length > 0) return false;
  const sameEntity =
    (observation.entity?.entityKind ?? null) === row.entity &&
    (observation.entity?.entityId ?? null) === row.id;
  if (!sameEntity || observation.label !== row.title) return false;
  if (observation.value === null) return true;
  return (
    (typeof observation.value === "string" ||
      typeof observation.value === "number") &&
    row.trailing !== null &&
    String(observation.value) === row.trailing
  );
}

function isMatchingRef(row: ReportRecordRow, ref: SourceRef | null): boolean {
  if (!ref || !row.entity || !row.id) return false;
  return row.entity === ref.entityKind && row.id === ref.entityId;
}

/**
 * Fully expanded priority ledger backed directly by `resolutionEvidence.chain`
 * and `resolutionEvidence.steps` in server order, with no collapsed disclosures
 * or client-side row caps.
 */
export function ResolutionEvidence({
  evidence,
  renderFieldWhy,
  resetPreviewSource,
  previewingReset = false,
}: {
  evidence?: FieldExplanationOutput["resolutionEvidence"];
  renderFieldWhy?: RenderFieldWhy;
  /** Server-identified source that would decide on reset, when available. */
  resetPreviewSource?: SourceRef | null;
  previewingReset?: boolean;
}) {
  if (!evidence) return null;
  const contributors = evidence.contributors ?? [];
  // Single records share one header. Keep independent priority chains intact.
  const first = contributors[0]?.chain;
  const flat =
    first &&
    contributors.every(
      ({ chain, steps, coverage }) =>
        chain.rows.length === 1 &&
        (!chain.title || chain.title === chain.rows[0]?.title) &&
        !chain.footer &&
        !steps?.length &&
        !coverage?.omitted,
    );
  const contributorKeys = uniqueKeys(
    contributors,
    (item) => item.chain.key ?? item.chain.title ?? "contributor",
  );
  const nextSource = resetPreviewSource ?? null;
  return (
    <section
      aria-label="Field sources"
      className="grid min-w-0 gap-3 border-t border-border pt-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={sectionLabelClassName}>
          {evidence.chain.title ?? "All sources in priority order"}
        </h3>
        {evidence.outcome === "mixed" ? (
          <Badge variant="warning" size="xs">
            Mixed
          </Badge>
        ) : evidence.outcome === "blocked" ? (
          <Badge variant="destructive" size="xs">
            Blocked
          </Badge>
        ) : null}
      </div>

      <ResolutionLedger
        block={evidence.chain}
        steps={evidence.steps}
        nextSource={nextSource}
        previewingReset={previewingReset}
        renderFieldWhy={renderFieldWhy}
      />

      {evidence.coverage && evidence.coverage.omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          Showing {evidence.coverage.shown} of {evidence.coverage.total}{" "}
          evaluation rows.
        </p>
      ) : null}

      {evidence.branches && evidence.branches.omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          Showing {evidence.branches.shown} of {evidence.branches.total}{" "}
          inventory entries.
        </p>
      ) : null}

      {contributors.length > 0 ? (
        <section
          aria-label="Contributing records"
          className="grid min-w-0 gap-3 border-t border-border pt-3"
        >
          <h4 className={sectionLabelClassName}>
            Contributing records ({contributors.length})
          </h4>
          {flat ? (
            <ResolutionLedger
              block={{
                ...first,
                title: undefined,
                rows: contributors.flatMap(({ chain }) => chain.rows),
              }}
              nextSource={null}
              previewingReset={false}
              renderFieldWhy={renderFieldWhy}
            />
          ) : (
            contributors.map((contributor, index) => (
              <ContributorLedger
                key={contributorKeys[index]}
                contributor={contributor}
                renderFieldWhy={renderFieldWhy}
              />
            ))
          )}
        </section>
      ) : null}
    </section>
  );
}

function ContributorLedger({
  contributor,
  renderFieldWhy,
}: {
  contributor: NonNullable<Evidence["contributors"]>[number];
  renderFieldWhy?: RenderFieldWhy;
}) {
  const block = contributor.chain;
  return (
    <div
      data-contributor-ledger=""
      className="grid min-w-0 gap-1.5 border-t border-border/70 pt-2.5 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <h5 className="font-medium text-foreground">
          <ShortcodeProse>{block.title ?? "Contributor"}</ShortcodeProse>
        </h5>
        {block.rows[0]?.trailing ? (
          <span className="font-medium text-muted-foreground">
            <ShortcodeProse>{block.rows[0].trailing}</ShortcodeProse>
          </span>
        ) : null}
      </div>
      <ResolutionLedger
        block={{ ...block, title: undefined }}
        steps={contributor.steps}
        nextSource={null}
        previewingReset={false}
        renderFieldWhy={renderFieldWhy}
      />
      {contributor.coverage && contributor.coverage.omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          Showing {contributor.coverage.shown} of {contributor.coverage.total}{" "}
          evaluation rows.
        </p>
      ) : null}
    </div>
  );
}

type LedgerEntry = {
  key: string;
  order: number;
  row: ReportRecordRow;
  steps: FieldDecisionStep[];
};

function buildLedgerEntries(
  block: Chain,
  steps?: Evidence["steps"],
): LedgerEntry[] {
  const stepsByRow = new Map<number, FieldDecisionStep[]>();
  const orphanSteps: FieldDecisionStep[] = [];
  for (const step of steps ?? []) {
    if (step.rowIndex < block.rows.length) {
      const list = stepsByRow.get(step.rowIndex);
      if (list) list.push(step);
      else stepsByRow.set(step.rowIndex, [step]);
    } else {
      orphanSteps.push(step);
    }
  }
  const rowIds = uniqueKeys(
    block.rows,
    (row) => row.key ?? `${row.entity ?? ""}:${row.id ?? ""}:${row.title}`,
  );
  const entries: LedgerEntry[] = block.rows.map((row, index) => ({
    key: rowIds[index]!,
    order: index + 1,
    row,
    steps: stepsByRow.get(index) ?? [],
  }));
  const orphanKeys = uniqueKeys(
    orphanSteps,
    (step) => `step:${step.rowIndex}:${step.source}`,
  );
  for (const [offset, step] of orphanSteps.entries()) {
    entries.push({
      key: orphanKeys[offset]!,
      order: entries.length + 1,
      row: {
        entity: step.branch?.entityKind ?? null,
        id: step.branch?.entityId ?? null,
        title: humanizeExplanationToken(step.source),
        trailing: null,
      },
      steps: [step],
    });
  }
  return entries;
}

const DESKTOP_GRID =
  "@min-[34rem]/field-ledger:grid-cols-[2rem_minmax(0,21%)_minmax(0,22%)_minmax(0,18%)_minmax(0,1fr)]";

function ResolutionLedger({
  block,
  steps,
  nextSource,
  previewingReset,
  renderFieldWhy,
}: {
  block: Chain;
  steps?: Evidence["steps"];
  nextSource: SourceRef | null;
  previewingReset: boolean;
  renderFieldWhy?: RenderFieldWhy;
}) {
  const entries = buildLedgerEntries(block, steps);
  return (
    <div className="grid min-w-0 gap-2">
      {entries.length === 0 ? (
        block.empty ? (
          <p className="text-xs text-muted-foreground">
            <ShortcodeProse>{block.empty}</ShortcodeProse>
          </p>
        ) : null
      ) : (
        <div className="@container/field-ledger overflow-hidden rounded-lg border border-border bg-card">
          <div
            aria-hidden="true"
            className={cn(
              "hidden bg-muted/50 text-[11px] font-medium text-muted-foreground @min-[34rem]/field-ledger:grid",
              DESKTOP_GRID,
            )}
          >
            <span className="px-1.5 py-2 text-center">#</span>
            <span className="px-2 py-2">Priority</span>
            <span className="px-2 py-2">Source</span>
            <span className="px-2 py-2">Value</span>
            <span className="px-2 py-2 pr-3">Why</span>
          </div>
          <ol
            aria-label={block.title ?? "All sources in priority order"}
            className="grid text-xs tabular-nums"
          >
            {entries.map((entry) => (
              <LedgerRowView
                key={entry.key}
                entry={entry}
                nextSource={nextSource}
                previewingReset={previewingReset}
                renderFieldWhy={renderFieldWhy}
              />
            ))}
          </ol>
        </div>
      )}
      {block.footer ? (
        <p className="text-xs text-muted-foreground">
          <ShortcodeProse>{block.footer}</ShortcodeProse>
        </p>
      ) : null}
      {block.links && block.links.length > 0 ? (
        <div className="flex flex-wrap gap-3 text-xs">
          {block.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="underline underline-offset-2"
            >
              {link.label}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function LedgerPriorityCell({
  row,
  primaryStep,
}: {
  row: ReportRecordRow;
  primaryStep: FieldDecisionStep | undefined;
}) {
  const sourceSubtitle =
    primaryStep &&
    primaryStep.source !== "self" &&
    !row.title
      .toLowerCase()
      .includes(humanizeExplanationToken(primaryStep.source).toLowerCase())
      ? humanizeExplanationToken(primaryStep.source)
      : null;
  const badges = row.badges ?? [];
  const badgeKeys = uniqueKeys(
    badges,
    (badge) => `${badge.tone ?? ""}:${badge.label}`,
  );
  return (
    <div className="col-start-2 row-start-1 grid min-w-0 content-start gap-0.5 [overflow-wrap:anywhere] @min-[34rem]/field-ledger:col-auto @min-[34rem]/field-ledger:row-auto @min-[34rem]/field-ledger:px-2 @min-[34rem]/field-ledger:py-2.5">
      <span className="font-medium text-foreground">
        <ShortcodeProse>{row.title}</ShortcodeProse>
      </span>
      {sourceSubtitle ? (
        <span className="text-[11px] text-muted-foreground">
          {sourceSubtitle}
        </span>
      ) : null}
      {primaryStep?.branch ? (
        <div className="pt-0.5">
          <ExplanationEntityLink
            entity={primaryStep.branch.entityKind}
            id={primaryStep.branch.entityId}
          />
        </div>
      ) : null}
      {badges.length > 0 ? (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {badges.map((badge, index) => (
            <Badge
              key={badgeKeys[index]}
              size="xs"
              variant={badge.tone ? BADGE_VARIANT[badge.tone] : "secondary"}
            >
              {badge.label}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function LedgerSourceCell({
  row,
  primaryStep,
  rowSourceName,
}: {
  row: ReportRecordRow;
  primaryStep: FieldDecisionStep | undefined;
  rowSourceName: string | null;
}) {
  const parsedRowEntity = row.entity
    ? entitySchema.safeParse(row.entity)
    : null;
  return (
    <div className="col-span-2 col-start-2 row-start-2 grid min-w-0 content-start gap-1 [overflow-wrap:anywhere] text-muted-foreground @min-[34rem]/field-ledger:col-auto @min-[34rem]/field-ledger:row-auto @min-[34rem]/field-ledger:px-2 @min-[34rem]/field-ledger:py-2.5 @min-[34rem]/field-ledger:text-foreground">
      {row.entity && row.id ? (
        parsedRowEntity?.success ? (
          <ExplanationEntityLink
            entity={parsedRowEntity.data}
            id={row.id}
            name={rowSourceName}
          />
        ) : (
          <ReportRefLink
            reference={{ entity: row.entity, id: row.id }}
            text={rowSourceName ?? row.id}
          />
        )
      ) : primaryStep?.source === "self" ? (
        <span className="text-muted-foreground">This record</span>
      ) : !row.time && !row.at && !row.externalLink ? (
        <span className="text-muted-foreground">—</span>
      ) : null}

      {row.time ? (
        <span className="text-[11px] text-muted-foreground">
          <ReportTimeDisplay time={row.time} />
        </span>
      ) : row.at ? (
        <span className="text-[11px] text-muted-foreground">
          <DateDisplay timestamp={row.at} stacked={false} />
        </span>
      ) : null}

      {row.externalLink ? (
        <a
          href={row.externalLink.url}
          title={row.externalLink.hint}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-[11px] underline underline-offset-2"
        >
          <span>{row.externalLink.label}</span>
          <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
        </a>
      ) : null}
    </div>
  );
}

function LedgerValueCell({
  row,
  status,
  statusLabel,
  isNextOnReset,
  previewingReset,
}: {
  row: ReportRecordRow;
  status: LedgerRowStatus;
  statusLabel: string | null;
  isNextOnReset: boolean;
  previewingReset: boolean;
}) {
  const isUsed = status === "used";
  const isBlocked = status === "blocked";
  const isPreviewTarget = isNextOnReset && previewingReset;
  return (
    <div className="col-start-3 row-start-1 grid max-w-[9.5rem] content-start gap-0.5 text-right [overflow-wrap:anywhere] @min-[34rem]/field-ledger:col-auto @min-[34rem]/field-ledger:row-auto @min-[34rem]/field-ledger:max-w-none @min-[34rem]/field-ledger:px-2 @min-[34rem]/field-ledger:py-2.5 @min-[34rem]/field-ledger:text-left">
      <span
        className={cn(
          "font-medium",
          isUsed || isPreviewTarget
            ? "font-semibold text-positive"
            : row.trailing
              ? "text-foreground"
              : "text-muted-foreground",
        )}
      >
        {row.trailing ? <ShortcodeProse>{row.trailing}</ShortcodeProse> : "—"}
      </span>
      {statusLabel ? (
        <span
          className={cn(
            "text-[11px] leading-snug",
            isUsed
              ? "font-semibold text-positive"
              : isBlocked
                ? "font-medium text-destructive"
                : "text-muted-foreground",
          )}
        >
          {isUsed ? `✓ ${statusLabel}` : statusLabel}
        </span>
      ) : null}
      {isNextOnReset ? (
        <span className="text-[11px] leading-snug font-semibold text-positive">
          {previewingReset ? "Reset preview" : "Next on reset"}
        </span>
      ) : null}
    </div>
  );
}

function StepObservationList({
  row,
  observations,
  renderFieldWhy,
}: {
  row: ReportRecordRow;
  observations: readonly ExplanationSource[];
  renderFieldWhy?: RenderFieldWhy;
}) {
  const keys = uniqueKeys(
    observations,
    (observation) =>
      `${observation.label}:${observation.entity?.entityId ?? "self"}`,
  );
  return (
    <div className="grid min-w-0 gap-1.5 border-t border-border/60 pt-1.5">
      {observations.map((observation, index) => {
        const name = observationName(observation);
        const sameAsRowSource =
          observation.entity !== null &&
          observation.entity.entityKind === row.entity &&
          observation.entity.entityId === row.id;
        const facts = observationFacts(observation);
        const showFacts =
          observation.entity === null ||
          (facts !== null &&
            (typeof facts !== "object" ||
              Array.isArray(facts) ||
              Object.keys(facts).length > 0));
        const showHeading =
          observation.label !== name || !observation.entity || sameAsRowSource;
        return (
          <div key={keys[index]} className="grid min-w-0 gap-1 text-xs">
            {showHeading || (observation.entity && !sameAsRowSource) ? (
              <div className="flex flex-wrap items-center gap-1">
                {showHeading ? (
                  <span className="font-medium text-foreground">
                    {observation.label}
                  </span>
                ) : null}
                {observation.entity && !sameAsRowSource ? (
                  <ExplanationEntityLink
                    entity={observation.entity.entityKind}
                    id={observation.entity.entityId}
                    name={name}
                  />
                ) : null}
              </div>
            ) : null}
            {observation.entity &&
            observation.fields &&
            observation.fields.length > 0 &&
            renderFieldWhy ? (
              <div className="flex flex-wrap items-center gap-2">
                <ObservedFieldLinks
                  target={observation.entity}
                  fields={observation.fields}
                  renderFieldWhy={renderFieldWhy}
                />
              </div>
            ) : null}
            {showFacts ? <ReadableExplanationValue value={facts} /> : null}
          </div>
        );
      })}
    </div>
  );
}

function LedgerWhyCell({
  row,
  steps,
  detailObservations,
  renderFieldWhy,
}: {
  row: ReportRecordRow;
  steps: readonly FieldDecisionStep[];
  detailObservations: readonly ExplanationSource[];
  renderFieldWhy?: RenderFieldWhy;
}) {
  const primaryStep = steps[0];
  const lines = row.lines ?? [];
  const lineKeys = uniqueKeys(
    lines,
    (line) =>
      `${line.tone ?? ""}:${line.text}:${line.ref?.id ?? line.url ?? ""}`,
  );
  const coverageSteps = steps.filter(
    (step) => step.coverage && step.coverage.omitted > 0,
  );
  const coverageKeys = uniqueKeys(
    coverageSteps,
    (step) => `cov:${step.rowIndex}:${step.source}`,
  );
  return (
    <div className="col-span-2 col-start-2 row-start-3 grid min-w-0 content-start gap-1.5 leading-5 [overflow-wrap:anywhere] @min-[34rem]/field-ledger:col-auto @min-[34rem]/field-ledger:row-auto @min-[34rem]/field-ledger:px-2 @min-[34rem]/field-ledger:py-2.5 @min-[34rem]/field-ledger:pr-3">
      {lines.length > 0 ? (
        <div className="grid min-w-0 gap-0.5">
          {lines.map((line, index) => (
            <p
              key={lineKeys[index]}
              className={cn(
                "min-w-0 break-words",
                line.tone ? TONE_TEXT[line.tone] : "text-foreground",
              )}
            >
              {line.ref ? (
                <ReportRefLink reference={line.ref} text={line.text} />
              ) : line.url ? (
                <a
                  href={line.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 underline underline-offset-2"
                >
                  <span>{line.text}</span>
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ) : (
                <ShortcodeProse>{line.text}</ShortcodeProse>
              )}
            </p>
          ))}
        </div>
      ) : primaryStep ? (
        <p className="text-muted-foreground">
          {humanizeExplanationToken(primaryStep.reason)}
        </p>
      ) : null}

      {detailObservations.length > 0 ? (
        <StepObservationList
          row={row}
          observations={detailObservations}
          renderFieldWhy={renderFieldWhy}
        />
      ) : null}

      {coverageSteps.map((step, index) => (
        <p
          key={coverageKeys[index]}
          className="text-[11px] text-muted-foreground"
        >
          Showing {step.coverage!.shown} of {step.coverage!.total} inputs.
        </p>
      ))}

      {row.detail ? (
        <div className="grid min-w-0 gap-0.5 border-t border-border/60 pt-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            {row.detail.label}
          </span>
          <pre className="overflow-x-auto rounded-sm bg-muted/40 p-1.5 font-mono text-[11px] break-words whitespace-pre-wrap">
            {row.detail.text}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function LedgerRowView({
  entry,
  nextSource,
  previewingReset,
  renderFieldWhy,
}: {
  entry: LedgerEntry;
  nextSource: SourceRef | null;
  previewingReset: boolean;
  renderFieldWhy?: RenderFieldWhy;
}) {
  const { order, row, steps } = entry;
  const primaryStep = steps[0];
  const status = rowStatusOf(primaryStep, row);
  const statusLabel =
    row.state?.label ??
    statusLabels[status] ??
    (primaryStep ? "Context" : null);
  const isUsed = status === "used";
  const isBlocked = status === "blocked";
  // A vendor can appear at multiple priorities with different eligibility.
  const isNextOnReset =
    status === "overridden" && isMatchingRef(row, nextSource);
  const isPreviewTarget = isNextOnReset && previewingReset;
  const observations = steps.flatMap((step) => step.observed);
  const matchingObservation =
    row.entity && row.id
      ? observations.find(
          (obs) =>
            obs.entity?.entityKind === row.entity &&
            obs.entity.entityId === row.id,
        )
      : undefined;
  const rowSourceName =
    (matchingObservation ? observationName(matchingObservation) : null) ??
    (isMatchingRef(row, nextSource) ? (nextSource?.name ?? null) : null) ??
    (row.title.trim().length > 0 ? row.title : null);
  const detailObservations = observations.filter(
    (observation) => !isTrivialDuplicateObservation(observation, row),
  );

  return (
    <li
      data-ledger-row={order}
      data-row-status={status}
      data-step-effect={primaryStep?.effect}
      data-next-on-reset={isNextOnReset ? "true" : undefined}
      className={cn(
        "grid grid-cols-[24px_minmax(0,1fr)_auto] gap-x-2 gap-y-1 border-t border-border px-2.5 py-2.5 first:border-t-0",
        "@min-[34rem]/field-ledger:gap-0 @min-[34rem]/field-ledger:p-0 @min-[34rem]/field-ledger:first:border-t",
        DESKTOP_GRID,
        isUsed && "bg-positive-surface/55",
        isBlocked && "bg-destructive-surface/25",
        isPreviewTarget && "bg-positive-surface/40",
      )}
    >
      <span
        className={cn(
          "row-span-3 font-mono text-xs leading-5 text-muted-foreground",
          "@min-[34rem]/field-ledger:row-auto @min-[34rem]/field-ledger:px-1.5 @min-[34rem]/field-ledger:py-2.5 @min-[34rem]/field-ledger:text-center",
          (isUsed || isPreviewTarget) && "font-semibold text-positive",
          isBlocked && "font-semibold text-destructive",
        )}
      >
        {order}
      </span>
      <LedgerPriorityCell row={row} primaryStep={primaryStep} />
      <LedgerSourceCell
        row={row}
        primaryStep={primaryStep}
        rowSourceName={rowSourceName}
      />
      <LedgerValueCell
        row={row}
        status={status}
        statusLabel={statusLabel}
        isNextOnReset={isNextOnReset}
        previewingReset={previewingReset}
      />
      <LedgerWhyCell
        row={row}
        steps={steps}
        detailObservations={detailObservations}
        renderFieldWhy={renderFieldWhy}
      />
    </li>
  );
}

function ObservedFieldLinks({
  target,
  fields,
  renderFieldWhy,
}: {
  target: NonNullable<
    NonNullable<Evidence["steps"]>[number]["observed"][number]["entity"]
  >;
  fields: readonly string[];
  renderFieldWhy: RenderFieldWhy;
}) {
  const metadata = useEntityMetadata(target.entityKind);
  return fields.map((key) => {
    const field = metadata.fields.fields.find(
      (candidate) => candidate.key === key,
    );
    return field?.explanation ? (
      <span key={key} className="inline-flex items-center gap-1">
        <span>{field.label}</span>
        {renderFieldWhy({
          entity: target.entityKind,
          id: target.entityId,
          field: key,
          label: field.label,
        })}
      </span>
    ) : null;
  });
}
