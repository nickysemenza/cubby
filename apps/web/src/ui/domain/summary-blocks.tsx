import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { formatCount, formatPercent } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Eyebrow } from "~/ui/primitives/eyebrow";

/**
 * The Summary lens's shared Paper & Hairline blocks. Every block draws only
 * what its caller hands it, hides itself when that is nothing, and groups on
 * the flat sheet with hairlines and whitespace instead of boxed cards.
 */

/** A fill a proportional mark may take: categorical series or a state. */
type SummaryTone =
  | "category-1"
  | "category-2"
  | "category-3"
  | "category-4"
  | "category-5"
  | "category-6"
  | "category-7"
  | "category-8"
  | "positive"
  | "warning"
  | "urgency"
  | "destructive"
  | "running"
  | "muted";

const TONE_FILL: Record<SummaryTone, string> = {
  "category-1": "bg-category-1",
  "category-2": "bg-category-2",
  "category-3": "bg-category-3",
  "category-4": "bg-category-4",
  "category-5": "bg-category-5",
  "category-6": "bg-category-6",
  "category-7": "bg-category-7",
  "category-8": "bg-category-8",
  positive: "bg-positive",
  warning: "bg-warning",
  urgency: "bg-urgency",
  destructive: "bg-destructive",
  running: "bg-running",
  muted: "bg-hairline-strong",
};

const CATEGORY_TONES: readonly SummaryTone[] = [
  "category-1",
  "category-2",
  "category-3",
  "category-4",
  "category-5",
  "category-6",
  "category-7",
  "category-8",
];

/** The nth categorical tone, cycling after eight. */
const categoryTone = (index: number): SummaryTone =>
  CATEGORY_TONES[index % CATEGORY_TONES.length] ?? "category-1";

/** A Summary section: a quiet heading on a hairline, then its content. */
export function SummarySection({
  id,
  title,
  action,
  children,
  className,
}: {
  id?: string;
  title?: ReactNode;
  /** Trailing header content: a count, a link into Full Record. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      id={id}
      aria-label={typeof title === "string" ? title : undefined}
      className={cn("min-w-0 border-t border-border pt-4", className)}
    >
      {title || action ? (
        <div className="mb-3 flex min-w-0 items-baseline justify-between gap-3">
          {title ? (
            <h3 className="min-w-0 text-sm font-semibold text-foreground-strong">
              {title}
            </h3>
          ) : (
            <span />
          )}
          {action ? (
            <div className="shrink-0 text-xs text-muted-foreground">
              {action}
            </div>
          ) : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** One `Label value` item on a masthead's meta row. */
export interface SummaryMetaItem {
  id: string;
  label?: ReactNode;
  value: ReactNode;
  /** A figure: SF Mono tabular. */
  figure?: boolean;
}

/**
 * The Summary's lede: a domain eyebrow, an optional serif display title and
 * dek, the state and kind badges, a meta row, and an optional sub-mode
 * switcher on the eyebrow line.
 */
export function SummaryMasthead({
  eyebrow,
  title,
  titleStyle = "editorial",
  dek,
  badges,
  meta = [],
  subModeSwitcher,
  className,
}: {
  eyebrow?: ReactNode;
  title?: ReactNode;
  /** `editorial` sets the title in the system serif; `heading` in SF Pro. */
  titleStyle?: "editorial" | "heading";
  /** One or two sentences under the title, in the serif. */
  dek?: ReactNode;
  badges?: ReactNode;
  meta?: readonly SummaryMetaItem[];
  subModeSwitcher?: ReactNode;
  className?: string;
}) {
  const hasMetaRow = Boolean(badges) || meta.length > 0;
  if (!eyebrow && !title && !dek && !hasMetaRow && !subModeSwitcher)
    return null;
  return (
    <header className={cn("flex min-w-0 flex-col gap-2", className)}>
      {eyebrow || subModeSwitcher ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          {eyebrow ? (
            <Eyebrow className="tracking-[0.06em] uppercase">{eyebrow}</Eyebrow>
          ) : (
            <span />
          )}
          {subModeSwitcher ? (
            <div className="shrink-0">{subModeSwitcher}</div>
          ) : null}
        </div>
      ) : null}
      {title ? (
        <h2
          className={cn(
            "min-w-0 text-balance text-foreground-strong",
            titleStyle === "editorial"
              ? "font-editorial text-2xl/tight font-semibold tracking-[-0.01em]"
              : "heading-page",
          )}
        >
          {title}
        </h2>
      ) : null}
      {dek ? (
        <p className="max-w-prose font-editorial text-base/relaxed text-pretty text-foreground-secondary">
          {dek}
        </p>
      ) : null}
      {hasMetaRow ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-muted-foreground">
          {badges ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {badges}
            </span>
          ) : null}
          {meta.map((item) => (
            <span key={item.id} className="min-w-0">
              {item.label ? <>{item.label} </> : null}
              <span
                className={cn(
                  "text-foreground",
                  item.figure && "font-mono tabular-nums",
                )}
              >
                {item.value}
              </span>
            </span>
          ))}
        </div>
      ) : null}
    </header>
  );
}

/** One segment of a figure's proportional split bar. */
interface SummarySplitSegment {
  id: string;
  label: string;
  value: number;
  tone?: SummaryTone;
}

/** A figure on the hero strip. */
export interface SummaryFigure {
  id: string;
  label: ReactNode;
  value: ReactNode;
  /** One quiet line under the figure. */
  context?: ReactNode;
  /** A proportional bar under the figure; drawn when the parts sum above 0. */
  split?: readonly SummarySplitSegment[];
  /** Jump to the figure's whole story. */
  onSelect?: () => void;
}

function SplitBar({ segments }: { segments: readonly SummarySplitSegment[] }) {
  const total = segments.reduce(
    (sum, segment) => sum + Math.max(segment.value, 0),
    0,
  );
  if (total <= 0) return null;
  return (
    <>
      <span className="sr-only">
        {segments
          .map(
            (segment) =>
              `${segment.label} ${formatPercent(Math.max(segment.value, 0) / total, { maximumFractionDigits: 0 })}`,
          )
          .join(", ")}
      </span>
      <span
        aria-hidden="true"
        className="mt-1.5 flex h-1.5 w-full max-w-56 gap-px overflow-hidden rounded-full bg-well"
      >
        {segments.map((segment, index) =>
          segment.value > 0 ? (
            <span
              key={segment.id}
              className={cn(
                "h-full",
                TONE_FILL[segment.tone ?? categoryTone(index)],
              )}
              style={{ width: `${(segment.value / total) * 100}%` }}
            />
          ) : null,
        )}
      </span>
    </>
  );
}

function FigureValue({
  figure,
  className,
}: {
  figure: SummaryFigure;
  className: string;
}) {
  return figure.onSelect ? (
    <button
      type="button"
      onClick={figure.onSelect}
      className={cn(
        "rounded-sm text-left text-inherit outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {figure.value}
    </button>
  ) : (
    <span className={className}>{figure.value}</span>
  );
}

/**
 * One large hero figure and up to three secondary figures, separated by
 * hairline rules, never boxed. Hierarchy comes from size alone: every figure
 * is SF Mono at regular weight.
 */
export function HeroFigureStrip({
  hero,
  secondary = [],
  label = "Key figures",
  className,
}: {
  hero?: SummaryFigure;
  secondary?: readonly SummaryFigure[];
  label?: string;
  className?: string;
}) {
  const rest = secondary.slice(0, 3);
  if (!hero && rest.length === 0) return null;
  return (
    <section aria-label={label} className={cn("min-w-0", className)}>
      <dl className="flex min-w-0 flex-wrap items-end gap-x-6 gap-y-4">
        {hero ? (
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="text-xs text-muted-foreground">{hero.label}</dt>
            <dd className="min-w-0">
              <FigureValue
                figure={hero}
                className="font-mono text-hero font-normal tracking-[-0.02em] text-foreground-strong tabular-nums"
              />
            </dd>
            {hero.context ? (
              <dd className="text-xs text-muted-foreground">{hero.context}</dd>
            ) : null}
            {hero.split ? (
              <dd>
                <SplitBar segments={hero.split} />
              </dd>
            ) : null}
          </div>
        ) : null}
        {rest.length > 0 ? (
          <div
            className={cn(
              "flex min-w-0 flex-wrap items-end gap-x-5 gap-y-3",
              hero && "sm:border-l sm:border-border sm:pl-6",
            )}
          >
            {rest.map((figure, index) => (
              <div
                key={figure.id}
                className={cn(
                  "flex min-w-0 flex-col gap-0.5",
                  index > 0 && "border-l border-border pl-5",
                )}
              >
                <dt className="text-xs text-muted-foreground">
                  {figure.label}
                </dt>
                <dd className="min-w-0">
                  <FigureValue
                    figure={figure}
                    className="font-mono text-xl/7 font-normal tracking-[-0.015em] text-foreground-strong tabular-nums"
                  />
                </dd>
                {figure.context ? (
                  <dd className="text-xs text-muted-foreground">
                    {figure.context}
                  </dd>
                ) : null}
                {figure.split ? (
                  <dd>
                    <SplitBar segments={figure.split} />
                  </dd>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </dl>
    </section>
  );
}

/** A real photo the grid shows. */
export interface SummaryPhoto {
  id: string;
  url: string;
  alt: string;
  caption?: string;
  onClick?: () => void;
}

/**
 * A clean inline photo grid: one photo as a stage, two or three as a row, four
 * or more as a 2×2 with the remainder counted. Nothing when there are no photos.
 */
export function CompactPhotoGrid({
  images,
  layout = "auto",
  label = "Photos",
  className,
}: {
  images: readonly SummaryPhoto[];
  /** `cover` draws only the first photo as a portrait cover. */
  layout?: "auto" | "cover";
  label?: string;
  className?: string;
}) {
  if (images.length === 0) return null;
  const cover = layout === "cover";
  const shown = cover ? images.slice(0, 1) : images.slice(0, 4);
  const hidden = images.length - shown.length;
  const columns =
    shown.length === 1
      ? "grid-cols-1"
      : shown.length === 2
        ? "grid-cols-2"
        : shown.length === 3
          ? "grid-cols-3"
          : "grid-cols-2";
  return (
    <section
      aria-label={label}
      className={cn(
        "grid min-w-0 gap-1.5",
        columns,
        cover ? "w-full max-w-48" : shown.length === 1 && "max-w-md",
        className,
      )}
    >
      {shown.map((image, index) => {
        const remainder = index === shown.length - 1 && hidden > 0;
        const body = (
          <>
            <span
              className={cn(
                "relative block w-full overflow-hidden rounded-well bg-well",
                cover
                  ? "aspect-[3/4]"
                  : shown.length === 1
                    ? "aspect-[4/3]"
                    : "aspect-square",
              )}
            >
              <Image
                src={image.url}
                alt={image.alt}
                displayWidth={shown.length === 1 ? 480 : 240}
                fit="cover"
                preview={false}
                className="h-full w-full"
              />
              {remainder ? (
                <span className="absolute inset-0 flex items-center justify-center bg-foreground/45 font-mono text-sm text-background tabular-nums">
                  +{formatCount(hidden)}
                </span>
              ) : null}
            </span>
            {image.caption ? (
              <span className="mt-1 block truncate text-2xs text-muted-foreground">
                {image.caption}
              </span>
            ) : null}
          </>
        );
        return image.onClick ? (
          <button
            key={image.id}
            type="button"
            onClick={image.onClick}
            aria-label={
              remainder ? `${image.alt}, and ${hidden} more` : image.alt
            }
            className="min-w-0 rounded-well text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {body}
          </button>
        ) : (
          <figure key={image.id} className="m-0 min-w-0">
            {body}
          </figure>
        );
      })}
    </section>
  );
}

/** One decision in a narrative's margin list. */
export interface NarrativeDecision {
  id: string;
  label: ReactNode;
  detail?: ReactNode;
}

/**
 * Editorial prose at a reading measure in the serif, with an optional drop
 * cap, a decision callout under the prose and a Decisions margin list.
 */
export function NarrativeBlock({
  title,
  attribution,
  children,
  dropCap = false,
  callout,
  decisions = [],
  decisionsTitle = "Decisions",
  className,
}: {
  title?: ReactNode;
  /** A quiet line naming where the prose came from. */
  attribution?: ReactNode;
  children: ReactNode;
  dropCap?: boolean;
  callout?: ReactNode;
  decisions?: readonly NarrativeDecision[];
  decisionsTitle?: string;
  className?: string;
}) {
  return (
    <SummarySection title={title} action={attribution} className={className}>
      <div
        className={cn(
          "grid min-w-0 gap-5",
          decisions.length > 0 && "md:grid-cols-[minmax(0,1fr)_13rem]",
        )}
      >
        <div className="min-w-0">
          <div
            className={cn(
              "max-w-prose font-editorial text-base/relaxed text-pretty text-foreground",
              dropCap &&
                "first-letter:float-left first-letter:mt-1 first-letter:mr-2 first-letter:font-editorial first-letter:text-[3.2em] first-letter:leading-[0.8] first-letter:font-semibold first-letter:text-foreground-strong",
            )}
          >
            {children}
          </div>
          {callout ? (
            <aside className="mt-3 max-w-prose border-l-2 border-primary pl-3 text-sm text-foreground">
              {callout}
            </aside>
          ) : null}
        </div>
        {decisions.length > 0 ? (
          <aside
            aria-label={decisionsTitle}
            className="min-w-0 border-t border-border pt-3 md:border-t-0 md:border-l md:pt-0 md:pl-4"
          >
            <Eyebrow className="mb-2 tracking-[0.06em] uppercase">
              {decisionsTitle}
            </Eyebrow>
            <ol className="space-y-2.5 text-sm">
              {decisions.map((decision) => (
                <li key={decision.id} className="min-w-0">
                  <span className="block text-foreground">
                    {decision.label}
                  </span>
                  {decision.detail ? (
                    <span className="block text-xs text-muted-foreground">
                      {decision.detail}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
          </aside>
        ) : null}
      </div>
    </SummarySection>
  );
}

/** A node on the milestone arc. */
export interface MilestoneNode {
  id: string;
  label: string;
  /** The node's date or detail under its label. */
  detail?: ReactNode;
  state: "completed" | "active" | "upcoming";
}

const MILESTONE_STATE_TEXT: Record<MilestoneNode["state"], string> = {
  completed: "done",
  active: "current",
  upcoming: "upcoming",
};

/**
 * A horizontal timeline: labelled nodes in order, a positive fill through the
 * last reached node, and an optional terracotta Today marker at a fractional
 * node index (1.5 sits halfway between the second and third nodes).
 */
export function MilestoneArc({
  label,
  nodes,
  today,
  className,
}: {
  /** Accessible name ("Season"). */
  label: string;
  nodes: readonly MilestoneNode[];
  today?: { at: number; label?: string };
  className?: string;
}) {
  if (nodes.length < 2) return null;
  const n = nodes.length;
  const span = n - 1;
  const reached = nodes.reduce(
    (last, node, index) => (node.state === "upcoming" ? last : index),
    -1,
  );
  const todayAt =
    today === undefined ? undefined : Math.min(Math.max(today.at, 0), span);
  const fillTo = Math.max(reached, todayAt ?? -1, 0);
  // Node i centres at (i + 0.5) / n of the width; the track runs between the
  // first and last centres.
  const centre = (at: number) => `${((at + 0.5) / n) * 100}%`;
  const trackWidth = (to: number) => `${(to / n) * 100}%`;
  return (
    <div className={cn("no-scrollbar min-w-0 overflow-x-auto", className)}>
      <div
        className="relative grid min-w-0 pt-5"
        style={{
          gridTemplateColumns: `repeat(${n}, minmax(4.5rem, 1fr))`,
        }}
      >
        <span
          aria-hidden="true"
          className="absolute top-[1.5625rem] h-px bg-hairline-strong"
          style={{ left: centre(0), width: trackWidth(span) }}
        />
        {fillTo > 0 ? (
          <span
            aria-hidden="true"
            className="absolute top-[1.5625rem] h-px bg-positive"
            style={{ left: centre(0), width: trackWidth(fillTo) }}
          />
        ) : null}
        {todayAt !== undefined ? (
          <span
            aria-hidden="true"
            className="absolute top-0 flex -translate-x-1/2 flex-col items-center"
            style={{ left: centre(todayAt) }}
          >
            <span className="text-2xs/4 font-medium text-urgency">
              {today?.label ?? "Today"}
            </span>
            <span className="h-3.5 w-px bg-urgency" />
          </span>
        ) : null}
        <ol aria-label={label} className="contents">
          {nodes.map((node) => (
            <li
              key={node.id}
              aria-current={node.state === "active" ? "step" : undefined}
              className="relative flex min-w-0 flex-col items-center px-1 text-center"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "relative z-10 mt-0.5 size-2.5 rounded-full",
                  node.state === "completed" && "bg-positive",
                  node.state === "active" &&
                    "bg-foreground-strong ring-3 ring-sheet",
                  node.state === "upcoming" &&
                    "border border-hairline-strong bg-sheet",
                )}
              />
              <span
                className={cn(
                  "mt-2 max-w-full text-xs text-balance",
                  node.state === "active"
                    ? "font-semibold text-foreground-strong"
                    : node.state === "completed"
                      ? "text-foreground"
                      : "text-muted-foreground",
                )}
              >
                {node.label}
                <span className="sr-only">
                  {`, ${MILESTONE_STATE_TEXT[node.state]}`}
                </span>
              </span>
              {node.detail ? (
                <span className="mt-0.5 max-w-full truncate font-mono text-2xs text-muted-foreground tabular-nums">
                  {node.detail}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/** One part of a stacked breakdown. */
export interface BreakdownItem {
  id: string;
  label: ReactNode;
  sublabel?: ReactNode;
  value: number;
  /** The value as drawn: money, a count. */
  display: ReactNode;
  tone?: SummaryTone;
  onSelect?: () => void;
}

/**
 * A proportional multi-segment bar over aligned breakdown rows; hovering a
 * segment or a row brings both forward together.
 */
export function StackedBreakdown({
  label,
  items,
  total,
  className,
}: {
  label: string;
  items: readonly BreakdownItem[];
  /** A closing total row. */
  total?: { label: ReactNode; display: ReactNode };
  className?: string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const sum = items.reduce((acc, item) => acc + Math.max(item.value, 0), 0);
  if (items.length === 0 || sum <= 0) return null;
  const toneOf = (item: BreakdownItem, index: number) =>
    item.tone ?? categoryTone(index);
  const share = (item: BreakdownItem) => Math.max(item.value, 0) / sum;
  const dim = (id: string) => active !== null && active !== id;
  return (
    <div className={cn("min-w-0", className)}>
      {/* The rows below carry every share in text; the bar is their picture. */}
      <div
        aria-hidden="true"
        className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-well"
        onPointerLeave={() => setActive(null)}
      >
        {items.map((item, index) =>
          item.value > 0 ? (
            <span
              key={item.id}
              onPointerEnter={() => setActive(item.id)}
              className={cn(
                "h-full transition-opacity duration-(--brand-motion-fast) ease-cozy",
                TONE_FILL[toneOf(item, index)],
                dim(item.id) && "opacity-35",
              )}
              style={{ width: `${share(item) * 100}%` }}
            />
          ) : null,
        )}
      </div>
      <ul
        aria-label={label}
        className="mt-3 text-sm"
        onPointerLeave={() => setActive(null)}
      >
        {items.map((item, index) => {
          const content = (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "mt-1.5 size-2 shrink-0 rounded-[2px]",
                  TONE_FILL[toneOf(item, index)],
                )}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-foreground">
                  {item.label}
                </span>
                {item.sublabel ? (
                  <span className="block truncate text-xs text-muted-foreground">
                    {item.sublabel}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0 text-right font-mono text-foreground tabular-nums">
                {item.display}
              </span>
              <span className="w-11 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums">
                {formatPercent(share(item), { maximumFractionDigits: 0 })}
              </span>
            </>
          );
          return (
            <li
              key={item.id}
              onPointerEnter={() => setActive(item.id)}
              className={cn(
                "transition-opacity duration-(--brand-motion-fast) ease-cozy",
                dim(item.id) && "opacity-55",
              )}
            >
              {item.onSelect ? (
                <button
                  type="button"
                  onClick={item.onSelect}
                  onFocus={() => setActive(item.id)}
                  onBlur={() => setActive(null)}
                  className="flex w-full min-w-0 items-start gap-2.5 rounded-sm py-1.5 text-left outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {content}
                </button>
              ) : (
                <div className="flex min-w-0 items-start gap-2.5 py-1.5">
                  {content}
                </div>
              )}
            </li>
          );
        })}
        {total ? (
          <li className="flex min-w-0 items-baseline gap-2.5 border-t border-hairline-strong py-1.5 font-medium">
            <span className="min-w-0 flex-1 pl-[1.125rem] text-foreground-strong">
              {total.label}
            </span>
            <span className="shrink-0 text-right font-mono text-foreground-strong tabular-nums">
              {total.display}
            </span>
            <span className="w-11 shrink-0" />
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/** One row on a receipt or spec slip. */
export interface ReceiptLine {
  id: string;
  label: ReactNode;
  sublabel?: ReactNode;
  value: ReactNode;
}

/** The slip's reconciliation or status stamp. */
export interface ReceiptStamp {
  label: ReactNode;
  tone: Extract<
    BadgeVariant,
    "positive" | "warning" | "urgency" | "destructive" | "secondary" | "info"
  >;
}

function ReceiptRows({ lines }: { lines: readonly ReceiptLine[] }) {
  return lines.map((line) => (
    <div
      key={line.id}
      className="flex min-w-0 items-baseline justify-between gap-4 py-1.5"
    >
      <dt className="min-w-0">
        <span className="block text-foreground">{line.label}</span>
        {line.sublabel ? (
          <span className="block text-xs text-muted-foreground">
            {line.sublabel}
          </span>
        ) : null}
      </dt>
      <dd className="shrink-0 text-right font-mono text-foreground tabular-nums">
        {line.value}
      </dd>
    </div>
  ));
}

/**
 * A hairline itemized slip: rows of label, sublabel and a right-aligned
 * figure, an optional subtotal block, a ruled total and a quiet stamp. The
 * `spec` variant draws the same rows between solid hairlines, for a spec or
 * key-facts sheet.
 */
export function ReceiptLedger({
  title,
  variant = "receipt",
  lines,
  subtotals = [],
  total,
  stamp,
  footnote,
  className,
}: {
  title?: ReactNode;
  variant?: "receipt" | "spec";
  lines: readonly ReceiptLine[];
  subtotals?: readonly ReceiptLine[];
  total?: { label: ReactNode; value: ReactNode };
  stamp?: ReceiptStamp;
  footnote?: ReactNode;
  className?: string;
}) {
  if (lines.length === 0 && subtotals.length === 0 && !total) return null;
  return (
    <div
      className={cn(
        "min-w-0 py-2 text-sm",
        variant === "receipt"
          ? "border-y border-dashed border-hairline-strong"
          : "border-t border-border",
        className,
      )}
    >
      {title || stamp ? (
        <div className="flex min-w-0 items-center justify-between gap-3 pb-1.5">
          {title ? (
            <Eyebrow className="tracking-[0.06em] uppercase">{title}</Eyebrow>
          ) : (
            <span />
          )}
          {stamp ? (
            <Badge
              variant={stamp.tone}
              size="lg"
              className="tracking-[0.04em] uppercase"
            >
              {stamp.label}
            </Badge>
          ) : null}
        </div>
      ) : null}
      {lines.length > 0 ? (
        <dl className="divide-y divide-hairline-soft">
          <ReceiptRows lines={lines} />
        </dl>
      ) : null}
      {subtotals.length > 0 ? (
        <dl className="mt-1 border-t border-border text-muted-foreground">
          <ReceiptRows lines={subtotals} />
        </dl>
      ) : null}
      {total ? (
        <dl className="mt-1 border-t border-hairline-strong">
          <div className="flex min-w-0 items-baseline justify-between gap-4 pt-2">
            <dt className="font-semibold text-foreground-strong">
              {total.label}
            </dt>
            <dd className="shrink-0 text-right font-mono text-base text-foreground-strong tabular-nums">
              {total.value}
            </dd>
          </div>
        </dl>
      ) : null}
      {footnote ? (
        <p className="pt-2 text-xs text-muted-foreground">{footnote}</p>
      ) : null}
    </div>
  );
}

/** A counted Full Record band the bridge links to. */
export interface FullRecordBridgeLink {
  id: string;
  label: string;
  count?: number;
}

/**
 * The Summary's way out: a quiet hairline footer naming the Full Record bands
 * this Summary left out, each a counted link that opens that band.
 */
export function FullRecordBridgeFooter({
  items,
  onOpenFullRecord,
  label = "In Full Record",
  className,
}: {
  items: readonly FullRecordBridgeLink[];
  onOpenFullRecord: (sectionId?: string) => void;
  label?: string;
  className?: string;
}) {
  return (
    <footer
      aria-label={label}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-2 border-t border-border pt-3 text-sm",
        className,
      )}
    >
      <span className="mr-1 text-muted-foreground">{label}</span>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => onOpenFullRecord(item.id)}
          className="relative inline-flex h-7 items-center gap-1.5 rounded-chip border border-border bg-sheet px-2 text-foreground outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring max-md:after:absolute max-md:after:-inset-y-2"
        >
          {item.label}
          {item.count !== undefined ? (
            <span
              className={cn(
                "font-mono text-xs tabular-nums",
                item.count === 0
                  ? "text-muted-foreground/60"
                  : "text-muted-foreground",
              )}
            >
              {formatCount(item.count)}
            </span>
          ) : null}
        </button>
      ))}
      <button
        type="button"
        onClick={() => onOpenFullRecord()}
        className="ml-auto inline-flex h-7 items-center gap-1 rounded-sm px-1 text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        Open Full Record
        <ArrowRightIcon aria-hidden="true" className="size-3.5" />
      </button>
    </footer>
  );
}
