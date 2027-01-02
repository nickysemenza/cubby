import { cn } from "cn";
import {
  createContext,
  type CSSProperties,
  type ReactNode,
  useContext,
} from "react";

import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { InfoIcon } from "~/ui/icons/info.gen";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { Ledger, LedgerCell, LedgerRow } from "./ledger";
import type { RecordTone } from "./record-list";

/** One labelled value. List-only parts are ignored by the inline layout. */
export interface Fact {
  /** Stable key; defaults to `label`. A columnar `RecordList` places the fact by this id. */
  id?: string;
  label: string;
  /** A muted, decorative attribute glyph leading the label. */
  icon?: ReactNode;
  value: ReactNode;
  tone?: RecordTone;
  /** Full text for a value a column may truncate. */
  title?: string;
  /** Extra classes on the value (`dd`), e.g. `font-mono tabular-nums`. */
  className?: string;
  /** List: quiet provenance beside the value; wraps within the value slot. */
  caption?: ReactNode;
  /** List: a browse/filter action kept outside editable values and links. */
  filterAction?: ReactNode;
  /** List: how the value is determined, behind a hover info control. */
  explanation?: ReactNode;
  /** List: the field's quality result beneath its value. */
  quality?: ReactNode;
  /** List: a stable row anchor for quality summary links. */
  anchor?: string;
  /** List: prose takes the full width instead of the value column. */
  fullWidth?: boolean;
  /** List: the heading above already names this fact; assistive tech keeps it. */
  labelHidden?: boolean;
  hide?: boolean;
}

/**
 * Set while a filter link is drawn as a named menu item rather than an icon
 * beside the value.
 */
const FactMenuContext = createContext(false);
export const useInFactMenu = () => useContext(FactMenuContext);

/** Places a fact (or its header label) in a columnar ledger's grid column. */
export function factColumnStyle(column: number | undefined) {
  if (column === undefined) return undefined;
  // SAFETY: React CSSProperties has no index signature for custom properties;
  // `--fact-column` is consumed only by ledger.css as a grid line number.
  return { "--fact-column": column } as CSSProperties;
}

export const TONE_TEXT = {
  positive: "text-positive",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
} as const satisfies Record<RecordTone, string>;

/**
 * List facts lay out as `grid` (responsive multi-column layout controlled by
 * ledger.css) or `compact` (a fixed label share with every value on one left
 * edge) on narrow surfaces such as the inspector.
 */
type FactsDensity = "grid" | "compact";
const FactsDensityContext = createContext<FactsDensity>("grid");

export function FactsDensityProvider({
  density,
  children,
}: {
  density: FactsDensity;
  children: ReactNode;
}) {
  return <FactsDensityContext value={density}>{children}</FactsDensityContext>;
}

/** Whether values sit in a compact fact list (a side column, an inspector). */
export const useCompactFacts = () =>
  useContext(FactsDensityContext) === "compact";

const FactsAddContext = createContext<(() => void) | null>(null);

/**
 * Where an empty editable fact goes to be filled in (the record's edit
 * dialog). Without one, empty facts read as a quiet dash.
 */
export function FactsAddProvider({
  onAdd,
  children,
}: {
  onAdd: (() => void) | null;
  children: ReactNode;
}) {
  return <FactsAddContext value={onAdd}>{children}</FactsAddContext>;
}

export function useFactsAdd() {
  return useContext(FactsAddContext);
}

/** The one spelling of a value nobody recorded. */
export function NotRecordedValue() {
  return (
    <span className="whitespace-nowrap text-muted-foreground">
      Not recorded
    </span>
  );
}

/** The quiet value an empty editable fact shows. */
export function AddFactValue({
  label,
  onAdd,
}: {
  label: string;
  onAdd: () => void;
}) {
  // Callers pass either the field ("barcode") or the action ("Add barcode").
  const name = /^add\s/i.test(label) ? label : `Add ${label}`;
  return (
    <button
      type="button"
      aria-label={name}
      onClick={onAdd}
      className="group/add relative inline-flex cursor-pointer items-center gap-1.5 rounded-chip text-muted-foreground outline-none hover:text-foreground-strong focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
    >
      Not recorded
      {/* Visible at rest: touch and keyboard have no hover to reveal it. */}
      <span className="text-muted-foreground underline-offset-2 group-hover/add:text-foreground-strong group-hover/add:underline">
        <span aria-hidden>+ </span>Add
      </span>
    </button>
  );
}

type FactsProps = {
  facts: readonly Fact[];
  /**
   * `inline`: `Label value · Label value` in one wrapping line (record rows,
   * evidence). `list`: the detail and inspector property list, one row per
   * fact with captions, info controls and quality results.
   */
  layout: "inline" | "list";
  /** Inline: grid column per fact id, set by a columnar `RecordRow`. */
  columnOf?: (id: string) => number | undefined;
  className?: string;
};

/**
 * Labelled values as one `dl`: a muted label and a foreground value. Inside a
 * columnar `RecordList` the inline `dl` dissolves (`display: contents`), each
 * fact is placed by its column id, and the `dt` stays readable to assistive
 * tech while the header row shows the label once (ledger.css).
 */
export function Facts({ facts, layout, columnOf, className }: FactsProps) {
  const visible = facts.filter(
    (fact) => !fact.hide && fact.value !== undefined,
  );
  const density = useContext(FactsDensityContext);
  if (visible.length === 0) return null;
  if (layout === "list") {
    return (
      <Ledger
        as="dl"
        variant="facts"
        data-facts-layout={density}
        className={className}
      >
        {visible.map((fact) => (
          <FactRow key={fact.id ?? fact.label} fact={fact} />
        ))}
      </Ledger>
    );
  }
  return (
    <dl
      data-fact-list="inline"
      className={cn(
        "flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1",
        className,
      )}
    >
      {visible.map((fact) => {
        const id = fact.id ?? fact.label;
        return (
          <div
            key={id}
            data-fact={id}
            className="flex max-w-full min-w-0 items-baseline gap-1.5"
            style={factColumnStyle(columnOf?.(id))}
          >
            <dt
              className={
                fact.labelHidden
                  ? "sr-only"
                  : "whitespace-nowrap text-muted-foreground"
              }
            >
              <FactLabelIcon icon={fact.icon} />
              {fact.label}
            </dt>
            <dd
              title={fact.title}
              className={cn(
                "min-w-0 wrap-anywhere text-foreground [&_.money]:whitespace-nowrap",
                fact.tone && TONE_TEXT[fact.tone],
                fact.className,
              )}
            >
              {fact.value}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function FactLabelIcon({ icon }: { icon: ReactNode }) {
  if (!icon) return null;
  return (
    <span
      aria-hidden="true"
      data-slot="fact-icon"
      className="mr-1.5 inline-flex align-[-2px] text-muted-foreground"
    >
      {icon}
    </span>
  );
}

/**
 * Touch has no hover to reveal a row's filter, so the label opens it by name.
 */
function FactLabelMenu({ fact }: { fact: Fact }) {
  return (
    <Popover>
      <PopoverTrigger
        data-slot="fact-menu"
        aria-label={`More about ${fact.label.toLocaleLowerCase()}`}
        className="relative rounded-chip text-left underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
      >
        {fact.label}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-fit max-w-(--available-width) p-1"
      >
        <FactMenuContext value>{fact.filterAction}</FactMenuContext>
      </PopoverContent>
    </Popover>
  );
}

function FactRow({ fact }: { fact: Fact }) {
  const touch = useMediaQuery("(hover: none)", false);
  const menu = touch && Boolean(fact.filterAction) && !fact.labelHidden;
  const filterAction = menu ? null : fact.filterAction;
  return (
    <LedgerRow as="div" id={fact.anchor} data-full-width={fact.fullWidth}>
      <LedgerCell
        as="dt"
        slot="primary"
        data-slot="fact-label"
        className={fact.labelHidden ? "sr-only" : "text-muted-foreground"}
      >
        <FactLabelIcon icon={fact.icon} />
        {menu ? <FactLabelMenu fact={fact} /> : fact.label}
      </LedgerCell>
      <LedgerCell
        as="dd"
        slot="secondary"
        data-slot="fact-value"
        title={fact.title}
      >
        <CellSurfaceProvider value="ledger">
          <div
            className={cn(
              "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 wrap-anywhere [&_.money]:whitespace-nowrap [&>*]:max-w-full [&>*]:min-w-0",
              fact.tone && TONE_TEXT[fact.tone],
              fact.className,
            )}
          >
            {fact.value}
            {fact.caption && (
              <span className="min-w-0 text-xs text-muted-foreground">
                {fact.caption}
              </span>
            )}
            {fact.quality}
          </div>
        </CellSurfaceProvider>
      </LedgerCell>
      {(filterAction || fact.explanation) && (
        <LedgerCell as="dd" slot="actions">
          <div className="relative flex items-center justify-end gap-1 max-md:-my-2.5">
            {filterAction ? (
              <span data-slot="fact-filter" className="flex">
                {filterAction}
              </span>
            ) : null}
            {fact.explanation ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      data-slot="fact-explain"
                      aria-label={`How ${fact.label.toLowerCase()} is determined`}
                    />
                  }
                >
                  <InfoIcon aria-hidden className="size-3.5" />
                </PopoverTrigger>
                <PopoverContent className="max-h-[min(42rem,85dvh,var(--available-height))] w-100 max-w-(--available-width) overflow-y-auto overscroll-contain p-0">
                  {fact.explanation}
                </PopoverContent>
              </Popover>
            ) : null}
          </div>
        </LedgerCell>
      )}
    </LedgerRow>
  );
}
