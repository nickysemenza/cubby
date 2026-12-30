import { entitySchema, type Entity } from "@cubby/schemas/entity";
import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import type {
  FieldDecisionStep,
  FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ReportRefLink } from "~/entity/components/report-ref-link";
import { ReportTimeDisplay } from "~/entity/entity-detail/records-ledger";
import { useEntityMetadata } from "~/entity/metadata";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";

import {
  AllocationShareFacts,
  allocationShareOf,
  ExplanationEntityLink,
  humanizeExplanationToken,
  inspectorSectionClassName,
  ReadableExplanationValue,
  sectionLabelClassName,
  type ExplanationSource,
  type ExplanationValue,
} from "./explanation-primitives";
import { VendorOwnerDefaultToggle } from "./vendor-owner-default-toggle";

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

type SummarizedShare = {
  source: ExplanationSource;
  share: NonNullable<ReturnType<typeof allocationShareOf>>;
};
export type AllocationSummary = {
  /** Shares the summary lists, so the Evidence section leaves them out. */
  shares: readonly SummarizedShare[];
  /** The main chain has no rows of its own, so the summary line stands in. */
  replacesChain: boolean;
  follows: string;
  count: string;
  method: string | null;
};

const categoryAllocationMethods: Partial<Record<string, string>> = {
  positive:
    "Cubby splits this charge in proportion to item prices above $0, then adds up the shares in each category. If every item costs $0, the split is even.",
  refund:
    "Each refunded item gets a share based on its part of the total item refunds. Cubby adds the shares by category.",
  default: "Cubby uses the purchase’s default category if one is set.",
};

/**
 * How an allocated value divides. A chain with no rows only says that the
 * value follows its contributors, which the summary line says once.
 */
export function allocationSummaryOf(
  data: Pick<
    FieldExplanationOutput,
    "resolutionEvidence" | "sources" | "truncated"
  >,
): AllocationSummary | null {
  const evidence = data.resolutionEvidence;
  if (!evidence) return null;
  const { chain, steps, outcome } = evidence;
  const contributors = evidence.contributors?.length ?? 0;
  const shares =
    contributors > 0 || outcome === "mixed" || chain.rows.length === 0
      ? data.sources.flatMap((source) => {
          const share = allocationShareOf(source);
          return share ? [{ source, share }] : [];
        })
      : [];
  const replacesChain =
    chain.rows.length === 0 &&
    (contributors > 0 || shares.length > 0) &&
    (outcome === "mixed" || outcome === "resolved") &&
    !chain.title &&
    !chain.links?.length &&
    !steps?.length;
  if (!replacesChain && shares.length === 0) return null;
  const shown = shares.length || contributors;
  // Bounded evidence undercounts, so the server's own total is quoted then.
  const counted = !data.truncated && contributors > 0;
  const method = shares.find(({ share }) =>
    Object.hasOwn(categoryAllocationMethods, share.basis),
  )?.share.basis;
  return {
    shares,
    replacesChain,
    follows:
      method === "default"
        ? "No eligible items"
        : counted
          ? `Follows ${contributors} contributing ${contributors === 1 ? "item" : "items"}`
          : chain.empty,
    count:
      (data.truncated && chain.footer) ||
      `${shown} ${shown === 1 ? "share" : "shares"}`,
    method: method ? (categoryAllocationMethods[method] ?? null) : null,
  };
}

/** Each category's share of an allocated value, one line apiece. */
export function AllocationShares({
  shares,
}: Pick<AllocationSummary, "shares">) {
  if (shares.length === 0) return null;
  const keys = uniqueKeys(
    shares,
    ({ source }) => source.entity?.entityId ?? source.label,
  );
  return (
    <ul
      aria-label="Allocation shares"
      className="grid min-w-0 gap-1 rounded-well bg-well px-2.5 py-1.5 text-xs"
    >
      {shares.map(({ source, share }, index) => (
        <li
          key={keys[index]}
          data-allocation-share=""
          className="flex min-h-6 min-w-0 items-center justify-between gap-2"
        >
          {source.entity ? (
            // A pill's own fill is the well's, so here it takes the sheet's.
            <span className="inline-flex min-w-0 rounded-chip border border-border [&_[data-entity-pill]]:bg-sheet">
              <ExplanationEntityLink
                entity={source.entity.entityKind}
                id={source.entity.entityId}
                oneLine
              />
            </span>
          ) : (
            <span className="min-w-0 truncate font-medium text-foreground">
              Unclassified
            </span>
          )}
          <AllocationShareFacts {...share} />
        </li>
      ))}
    </ul>
  );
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

/** Consulted without supplying the value, so the row recedes. */
const isPassedOver = (status: LedgerRowStatus) =>
  status === "skipped" || status === "fallback";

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

export function observationFacts(
  observation: ExplanationSource,
): ExplanationValue {
  const parsed = observationRecord.safeParse(observation.value);
  if (!parsed.success || !observation.entity) return observation.value;
  return Object.fromEntries(
    Object.entries(parsed.data).filter(
      ([key, value]) =>
        key !== "name" && !(value === observation.entity?.entityId),
    ),
  );
}

/** Whether an observation describes the row's own record (or its lack of one). */
function isRowSource(
  observation: ExplanationSource,
  row: ReportRecordRow,
): boolean {
  return (
    (observation.entity?.entityKind ?? null) === row.entity &&
    (observation.entity?.entityId ?? null) === row.id
  );
}

function isTrivialDuplicateObservation(
  observation: ExplanationSource,
  row: ReportRecordRow,
): boolean {
  if (observation.fields && observation.fields.length > 0) return false;
  if (!isRowSource(observation, row) || observation.label !== row.title)
    return false;
  if (observation.value === null) return true;
  return (
    (typeof observation.value === "string" ||
      typeof observation.value === "number") &&
    row.trailing !== null &&
    String(observation.value) === row.trailing
  );
}

const categoryBindingSchema = z.strictObject({
  mode: z.string().min(1),
  category: z.string().nullable().optional(),
});
type CategoryBinding = {
  observation: ExplanationSource;
  mode: string;
  category: ReturnType<typeof parseShortcode>;
};

/**
 * A category's own binding (`inherit`, `mapped`, …) fits beside its pill, with
 * the category it maps to in the value column. Anything richer stays below.
 */
function rowCategoryBinding(
  observations: readonly ExplanationSource[],
  row: ReportRecordRow,
): CategoryBinding | null {
  for (const observation of observations) {
    if (observation.fields?.length || !isRowSource(observation, row)) continue;
    const parsed = categoryBindingSchema.safeParse(
      observationFacts(observation),
    );
    if (!parsed.success) continue;
    const code = parsed.data.category ?? null;
    const category = code === null ? null : parseShortcode(code);
    if (code !== null && !category) continue;
    return { observation, mode: parsed.data.mode, category };
  }
  return null;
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
  chainSummarized = false,
}: {
  evidence?: FieldExplanationOutput["resolutionEvidence"];
  renderFieldWhy?: RenderFieldWhy;
  /** Server-identified source that would decide on reset, when available. */
  resetPreviewSource?: SourceRef | null;
  previewingReset?: boolean;
  /** The value summary above already stands in for a chain without rows. */
  chainSummarized?: boolean;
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
      className={cn("grid gap-1.5 empty:hidden", inspectorSectionClassName)}
    >
      {chainSummarized ? null : (
        <>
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
        </>
      )}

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
          className={cn(
            "grid gap-1.5",
            !chainSummarized && inspectorSectionClassName,
          )}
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
            <div className="grid min-w-0 gap-2">
              {contributors.map((contributor, index) => (
                <ContributorLedger
                  key={contributorKeys[index]}
                  contributor={contributor}
                  renderFieldWhy={renderFieldWhy}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
    </section>
  );
}

/**
 * Contributor chains prepend a summary of the record itself before their first
 * decision. No step decides on that row, so it is the contributor's heading.
 */
function splitContributorSummary({
  chain,
  steps,
}: NonNullable<Evidence["contributors"]>[number]) {
  const [summary, ...rows] = chain.rows;
  if (!summary || summary.detail || steps?.some((step) => step.rowIndex === 0))
    return { summary: null, rows: chain.rows, steps };
  return {
    summary,
    rows,
    steps: steps?.map((step) => ({ ...step, rowIndex: step.rowIndex - 1 })),
  };
}

function ContributorLedger({
  contributor,
  renderFieldWhy,
}: {
  contributor: NonNullable<Evidence["contributors"]>[number];
  renderFieldWhy?: RenderFieldWhy;
}) {
  const block = contributor.chain;
  const { summary, rows, steps } = splitContributorSummary(contributor);
  return (
    <div
      data-contributor-ledger=""
      className="@container -mx-3 grid min-w-0 gap-1 border-t border-border px-3 pt-2 first:border-t-0 first:pt-0"
    >
      {summary ? (
        <ContributorHeader
          title={block.title ?? summary.title}
          summary={summary}
        />
      ) : (
        <h5 className="text-xs font-medium text-foreground">
          <ShortcodeProse>{block.title ?? "Contributor"}</ShortcodeProse>
        </h5>
      )}
      {rows.length > 0 || steps?.length || !summary ? (
        <ResolutionLedger
          block={{ ...block, title: undefined, rows }}
          steps={steps}
          nextSource={null}
          previewingReset={false}
          renderFieldWhy={renderFieldWhy}
        />
      ) : null}
      {contributor.coverage && contributor.coverage.omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          Showing {contributor.coverage.shown} of {contributor.coverage.total}{" "}
          evaluation rows.
        </p>
      ) : null}
    </div>
  );
}

/** One line: the record, what it contributes, and the value it settled on. */
function ContributorHeader({
  title,
  summary,
}: {
  title: string;
  summary: ReportRecordRow;
}) {
  return (
    <div
      data-contributor-header=""
      className="flex min-w-0 items-start justify-between gap-x-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
        {/* The title asks for 12rem, then grows; a caption that no longer fits
          beside it moves below instead of squeezing it. */}
        <h5 className="flex min-h-6 max-w-max min-w-0 shrink grow basis-48 items-center font-semibold text-foreground-strong">
          {summary.entity && summary.id ? (
            <LedgerSourceCell row={summary} rowSourceName={title} />
          ) : (
            <span className="min-w-0 truncate" title={title}>
              <ShortcodeProse>{title}</ShortcodeProse>
            </span>
          )}
        </h5>
        <div className="flex max-w-full flex-wrap items-center gap-x-1.5 text-2xs text-muted-foreground empty:hidden">
          {summary.title !== title ? (
            <span>
              <ShortcodeProse>{summary.title}</ShortcodeProse>
            </span>
          ) : null}
          <LedgerRowLinks row={summary} />
          <LedgerLines lines={summary.lines ?? []} inheritTone />
          <LedgerBadges row={summary} />
        </div>
      </div>
      <div className="flex min-h-6 max-w-[52cqi] shrink-0 flex-wrap items-center justify-end gap-x-1.5 text-right [overflow-wrap:anywhere]">
        {summary.trailing ? (
          <span className="font-semibold text-foreground-strong">
            <ShortcodeProse>{summary.trailing}</ShortcodeProse>
          </span>
        ) : null}
        {summary.state ? (
          <span className="text-2xs text-muted-foreground">
            {summary.state.label}
          </span>
        ) : null}
      </div>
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
        <div className="min-w-0">
          <ol
            aria-label={block.title ?? "All sources in priority order"}
            // Rows bleed to the inspector's edges, so a used row's tint does.
            className="@container -mx-3 grid text-xs tabular-nums"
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

function LedgerBadges({ row }: { row: ReportRecordRow }) {
  const badges = row.badges ?? [];
  const badgeKeys = uniqueKeys(
    badges,
    (badge) => `${badge.tone ?? ""}:${badge.label}`,
  );
  return badges.map((badge, index) => (
    <Badge
      key={badgeKeys[index]}
      size="xs"
      variant={badge.tone ? BADGE_VARIANT[badge.tone] : "secondary"}
    >
      {badge.label}
    </Badge>
  ));
}

function LedgerPriorityCell({
  row,
  rowSourceName,
  primaryStep,
  mode,
  status,
}: {
  row: ReportRecordRow;
  primaryStep: FieldDecisionStep | undefined;
  rowSourceName: string | null;
  mode: string | null;
  status: LedgerRowStatus;
}) {
  const source =
    primaryStep && primaryStep.source !== "self"
      ? humanizeExplanationToken(primaryStep.source)
      : null;
  const sourceSubtitle =
    source && !row.title.toLowerCase().includes(source.toLowerCase())
      ? source
      : null;
  // The pill's mark already draws its record type (normalize snake_case vs camelCase).
  const drawnByPill =
    Boolean(row.id && row.entity && primaryStep?.source) &&
    humanizeExplanationToken(primaryStep!.source).toLowerCase() ===
      humanizeExplanationToken(row.entity!).toLowerCase();
  return (
    <div className="col-start-2 row-start-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 [overflow-wrap:anywhere]">
      {!row.entity || !row.id || rowSourceName !== row.title ? (
        <span
          className={cn(
            "font-medium",
            isPassedOver(status) ? "text-muted-foreground" : "text-foreground",
          )}
        >
          <ShortcodeProse>{row.title}</ShortcodeProse>
        </span>
      ) : null}
      <span className="flex max-w-full min-w-0 items-center gap-1.5 empty:hidden">
        <LedgerSourceCell row={row} rowSourceName={rowSourceName} />
        {mode ? (
          <span
            data-row-mode={mode}
            className={cn(
              "shrink-0 text-2xs",
              status === "used"
                ? "text-foreground-secondary"
                : "text-muted-foreground",
            )}
          >
            {mode.replaceAll("_", " ")}
          </span>
        ) : null}
      </span>
      <LedgerRowLinks row={row} />
      {sourceSubtitle ? (
        <span
          className={
            drawnByPill ? "sr-only" : "text-[11px] text-muted-foreground"
          }
        >
          {sourceSubtitle}
        </span>
      ) : null}
      {primaryStep?.branch ? (
        <ExplanationEntityLink
          entity={primaryStep.branch.entityKind}
          id={primaryStep.branch.entityId}
          oneLine
        />
      ) : null}
      <LedgerBadges row={row} />
    </div>
  );
}

function LedgerSourceCell({
  row,
  rowSourceName,
}: {
  row: ReportRecordRow;
  rowSourceName: string | null;
}) {
  if (!row.entity || !row.id) return null;
  const parsedRowEntity = entitySchema.safeParse(row.entity);
  return parsedRowEntity.success ? (
    <ExplanationEntityLink
      entity={parsedRowEntity.data}
      id={row.id}
      name={rowSourceName}
      oneLine
    />
  ) : (
    <ReportRefLink
      reference={{ entity: row.entity, id: row.id }}
      text={rowSourceName ?? row.id}
    />
  );
}

/** When the row happened and the outside page that shows it. */
function LedgerRowLinks({ row }: { row: ReportRecordRow }) {
  return (
    <>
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
    </>
  );
}

function LedgerValueCell({
  row,
  status,
  statusLabel,
  category,
  isNextOnReset,
  previewingReset,
}: {
  row: ReportRecordRow;
  status: LedgerRowStatus;
  statusLabel: string | null;
  category: CategoryBinding["category"];
  isNextOnReset: boolean;
  previewingReset: boolean;
}) {
  const isUsed = status === "used";
  const isBlocked = status === "blocked";
  const isPreviewTarget = isNextOnReset && previewingReset;
  const valueClassName = cn(
    "min-w-0 truncate font-medium",
    isPassedOver(status) && "text-muted-foreground",
    (isUsed || isPreviewTarget) && "font-semibold text-positive",
  );
  return (
    <div className="col-start-3 row-start-1 grid max-w-[52cqi] min-w-0 text-right">
      <div className="flex min-w-0 items-baseline justify-end gap-x-1.5">
        {category ? (
          <EntityRefLink
            entity={category.type}
            id={category.shortcode}
            name={row.trailing}
            bare
            className={valueClassName}
          />
        ) : row.trailing ? (
          <span className={valueClassName} title={row.trailing}>
            <ShortcodeProse>{row.trailing}</ShortcodeProse>
          </span>
        ) : null}
        {statusLabel ? (
          <span
            className={cn(
              "shrink-0 text-[11px] leading-snug whitespace-nowrap",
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
      </div>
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
          observation.entity !== null && isRowSource(observation, row);
        const facts = observationFacts(observation);
        const showFacts =
          observation.entity === null ||
          (facts !== null &&
            (typeof facts !== "object" ||
              Array.isArray(facts) ||
              Object.keys(facts).length > 0));
        // The row itself already prints its title and its record's name.
        const showHeading = isRowSource(observation, row)
          ? observation.label !== row.title && observation.label !== name
          : observation.label !== name || !observation.entity;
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

function LedgerLines({
  lines,
  inheritTone = false,
}: {
  lines: NonNullable<ReportRecordRow["lines"]>;
  /** Untoned lines read as metadata instead of the row's result. */
  inheritTone?: boolean;
}) {
  const lineKeys = uniqueKeys(
    lines,
    (line) =>
      `${line.tone ?? ""}:${line.text}:${line.ref?.id ?? line.url ?? ""}`,
  );
  return lines.map((line, index) => (
    <p
      key={lineKeys[index]}
      className={cn(
        "min-w-0 break-words",
        line.tone ? TONE_TEXT[line.tone] : !inheritTone && "text-foreground",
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
  ));
}

function observedPartyId(observation: ExplanationSource): string | null {
  const parsed = observationRecord.safeParse(observation.value);
  if (!parsed.success) return null;
  const party = observationRecord.safeParse(parsed.data.party);
  if (!party.success) return null;
  const id = z.string().safeParse(party.data.id);
  return id.success && parseShortcode(id.data)?.type === "ledgerParty"
    ? id.data
    : null;
}

function vendorAccountToggleTarget(
  row: ReportRecordRow,
  steps: readonly FieldDecisionStep[],
): { accountId: string; partyId: string; enabled: boolean } | null {
  const step = steps.find(
    (candidate) =>
      candidate.reason === "vendor_enabled" ||
      candidate.reason === "vendor_disabled",
  );
  if (!step) return null;
  const observed = step.observed.find(
    (entry) => entry.entity?.entityKind === "vendorAccount",
  );
  const candidateId =
    row.entity === "vendorAccount" && row.id
      ? row.id
      : (observed?.entity?.entityId ?? null);
  const partyId = observed ? observedPartyId(observed) : null;
  if (
    !candidateId ||
    !partyId ||
    parseShortcode(candidateId)?.type !== "vendorAccount"
  )
    return null;
  return {
    accountId: candidateId,
    partyId,
    enabled: step.reason === "vendor_enabled",
  };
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
  const coverageSteps = steps.filter(
    (step) => step.coverage && step.coverage.omitted > 0,
  );
  const coverageKeys = uniqueKeys(
    coverageSteps,
    (step) => `cov:${step.rowIndex}:${step.source}`,
  );
  const reason =
    primaryStep &&
    primaryStep.reason !== "assigned" &&
    primaryStep.reason !== "not_set"
      ? primaryStep.reason
      : null;
  const vendorToggle = vendorAccountToggleTarget(row, steps);
  if (
    !lines.length &&
    !reason &&
    !detailObservations.length &&
    !coverageSteps.length &&
    !row.detail &&
    !vendorToggle
  )
    return null;
  return (
    <div className="col-span-2 col-start-2 grid min-w-0 gap-1 pt-0.5 leading-snug [overflow-wrap:anywhere]">
      {lines.length > 0 ? (
        <div className="grid min-w-0 gap-0.5">
          <LedgerLines lines={lines} />
        </div>
      ) : reason ? (
        <p className="text-muted-foreground">
          {humanizeExplanationToken(reason)}
        </p>
      ) : null}

      {vendorToggle ? <VendorOwnerDefaultToggle {...vendorToggle} /> : null}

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
  const binding = rowCategoryBinding(observations, row);
  const detailObservations = observations.filter(
    (observation) =>
      observation !== binding?.observation &&
      !isTrivialDuplicateObservation(observation, row),
  );

  return (
    <li
      data-ledger-row={order}
      data-row-status={status}
      data-step-effect={primaryStep?.effect}
      data-next-on-reset={isNextOnReset ? "true" : undefined}
      className={cn(
        "grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-1.5 border-t border-border px-3 first:border-t-0",
        isPassedOver(status) ? "py-1 text-muted-foreground" : "py-1.5",
        isUsed && "bg-positive-surface/55",
        isBlocked && "bg-destructive-surface/25",
        isPreviewTarget && "bg-positive-surface/40",
      )}
    >
      <span
        className={cn(
          "font-mono text-2xs text-muted-foreground",
          (isUsed || isPreviewTarget) && "font-semibold text-positive",
          isBlocked && "font-semibold text-destructive",
        )}
      >
        {order}
      </span>
      <LedgerPriorityCell
        row={row}
        primaryStep={primaryStep}
        rowSourceName={rowSourceName}
        mode={binding?.mode ?? null}
        status={status}
      />
      <LedgerValueCell
        row={row}
        status={status}
        statusLabel={statusLabel}
        category={binding?.category ?? null}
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
