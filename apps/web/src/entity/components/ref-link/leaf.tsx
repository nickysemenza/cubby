import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  Link,
  type LinkProps,
  type RegisteredRouter,
  type SearchParamOptions,
  useParams,
} from "@tanstack/react-router";
import { cva } from "class-variance-authority";
import { cn } from "cn";
import type { ReactNode } from "react";
import { Suspense, useEffect, useRef, useState } from "react";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityPill } from "~/entity/components/entity-pill";
import { recordTypeCode } from "~/entity/components/record-pill-identity";
import {
  entities,
  browserEntityDetailLink,
  entityDetailParams,
  entityLabel,
  isBrowserRoutedEntity,
  type EntityDetailParams,
  type EntityDetailRoute,
} from "~/entity/entities";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import { useIsInspected } from "~/entity/preview/inspected-record";
import { useInspectorRecordClick } from "~/entity/preview/inspector-record-drill";
import {
  hoverPreviewEntities,
  type HoverPreviewEntity,
} from "~/entity/preview/preview-entities";
import { useRecordOverlaySlots } from "~/entity/preview/record-overlay-slots";
import { useIdentityCell } from "~/ui/data-ink/stacked-value";
import { useInFactMenu } from "~/ui/domain/facts";
import {
  RecordPill,
  type RecordPillFact,
  RecordPillHost,
  useRecordPillSlots,
} from "~/ui/domain/record-pill";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { ExternalLinkIcon } from "~/ui/primitives/external-link";
import { HoverCard, HoverCardContent } from "~/ui/primitives/popover";
import { Spinner } from "~/ui/primitives/spinner";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import {
  isTitledReferenceEntity,
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "./reference-title";

// ── preview ────────────────────────────────────────────────────────────────

type PreviewRefLinkProps = {
  entity: HoverPreviewEntity;
  title: string;
  /**
   * The canonical public id used for both navigation and the preview query.
   * For `usda-food` this is `String(fdc_id)`.
   */
  id: string;
  /** The trigger content — a plain name, or a full pill body. */
  children: ReactNode;
  /** Backend-enriched canonical image for this record, or an explicit null. */
  displayImage: ImageUrlSummary | null;
  /** Preserve entity-specific marks while an image decodes or is unavailable. */
  fallbackMark?: ReactNode;
  /** An adjacent image/mark already supplies identity on this surface. */
  showIdentityMark?: boolean;
  openInNewTab?: boolean;
  className?: string;
  /** Replaces the drawn text as the link's name (a leaf-first path). */
  ariaLabel?: string;
  /** Runs before navigation; `preventDefault()` keeps the page. */
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
};

/** Hover intent, as the Base UI preview card trigger had it. */
const OPEN_DELAY_MS = 300;
const CLOSE_DELAY_MS = 150;

function useEntityHoverPreview<T extends HTMLElement>(
  entity: HoverPreviewEntity,
  id: string,
) {
  const renderHoverPreview = useRecordOverlaySlots()?.renderHoverPreview;
  const inspected = useIsInspected(entity, id);
  const triggerRef = useRef<T>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const schedule = (next: boolean, delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), delay);
  };
  const close = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  const intend = () => {
    if (!renderHoverPreview) return;
    setMounted(true);
    schedule(true, OPEN_DELAY_MS);
  };

  const triggerProps = renderHoverPreview
    ? {
        "data-record-preview-link": "",
        // Only an open preview claims Escape; every other key (a table's J/K,
        // Space, "/", a dialog's own Escape) keeps bubbling to its owner.
        onKeyDown: (event: React.KeyboardEvent<T>) => {
          if (event.key !== "Escape" || !open) return;
          event.stopPropagation();
          close();
        },
        onPointerEnter: (event: React.PointerEvent<T>) => {
          if (event.pointerType !== "mouse") return;
          if (event.currentTarget.closest("[data-table-scrolling]")) return;
          intend();
        },
        onPointerLeave: (event: React.PointerEvent<T>) => {
          if (event.pointerType === "mouse") schedule(false, CLOSE_DELAY_MS);
        },
        onFocus: (event: React.FocusEvent<T>) => {
          if (event.currentTarget.matches(":focus-visible")) intend();
        },
        onBlur: (event: React.FocusEvent<T>) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node && popupRef.current?.contains(next)))
            close();
        },
      }
    : {};

  const hoverCard =
    mounted && renderHoverPreview ? (
      // Controlled closed while inspected, as the drawer already shows it.
      <HoverCard
        open={open && !inspected}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <HoverCardContent
          anchor={triggerRef}
          ref={popupRef}
          onPointerEnter={() => clearTimeout(timer.current)}
          onPointerLeave={() => schedule(false, CLOSE_DELAY_MS)}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && triggerRef.current?.contains(next))
              return;
            if (!(next instanceof Node && event.currentTarget.contains(next)))
              close();
          }}
        >
          <Suspense
            fallback={
              <div className="flex justify-center py-4">
                <Spinner className="text-muted-foreground" />
              </div>
            }
          >
            {renderHoverPreview({ entity, id })}
          </Suspense>
        </HoverCardContent>
      </HoverCard>
    ) : null;

  return { triggerRef, triggerProps, hoverCard };
}

/**
 * A link to a record's detail page that, on hover/focus, opens a compact
 * preview hovercard (lazily fetched). The one place that owns "link +
 * preview": the inline variant and the dense recipe views (plain-text
 * children) both render through it. On touch there is no hover; the tap
 * navigates, so the preview is a pure pointer-device enhancement.
 *
 * Every reference cell of a table draws one, so at rest it is the link alone.
 * The preview card mounts beside it on the first mouse hover (never while the
 * table scrolls) or keyboard focus and anchors to the link; the link itself
 * never remounts, so focus and its place stay put.
 */
function PreviewRefLink({
  entity,
  id,
  title,
  children,
  displayImage,
  fallbackMark,
  showIdentityMark = true,
  openInNewTab,
  className,
  ariaLabel,
  onClick,
}: PreviewRefLinkProps) {
  const linkClass = cn(
    showIdentityMark && "inline-flex items-center gap-1",
    className,
  );
  const newTab = openInNewTab
    ? ({ target: "_blank", rel: "noopener noreferrer" } as const)
    : {};
  const { triggerRef, triggerProps, hoverCard } =
    useEntityHoverPreview<HTMLAnchorElement>(entity, id);
  return (
    <>
      <Link
        {...browserEntityDetailLink(entity, id)}
        ref={triggerRef}
        state={recordOpeningState(id, { title, image: displayImage })}
        className={linkClass}
        aria-label={ariaLabel}
        onClick={(event) => {
          event.stopPropagation();
          onClick?.(event);
        }}
        {...triggerProps}
        {...newTab}
      >
        {showIdentityMark && (
          <EntityIdentityMark
            entity={entity}
            id={id}
            name={title}
            displayImage={displayImage ?? null}
            fallback={fallbackMark}
          />
        )}
        {children}
      </Link>
      {hoverCard}
    </>
  );
}

/**
 * A selectable entity pill (click toggles selection instead of navigating).
 * It draws the shared `RecordPill` (mark, mixed-list type code, fact, badge)
 * in its `selected` state, inside a pressed-state button that also owns the
 * lazy hover/focus detail popover (with its Open action).
 */
export function SelectableEntityChip({
  entity,
  id,
  name,
  selected,
  disabled,
  onSelect,
  showTypeCode = false,
  fact,
  badge,
  displayImage,
  emoji,
}: {
  entity: HoverPreviewEntity;
  id: string;
  name: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  /** Draw the shortcode type prefix ("RCP" / "ING"), for mixed-type option groups. */
  showTypeCode?: boolean;
  /** Optional trailing quantity/value (e.g. "2 tsp"). */
  fact?: string | null;
  /** Optional trailing tag (e.g. "default"). */
  badge?: string | null;
  displayImage?: ImageUrlSummary | null;
  emoji?: string | null;
}) {
  const { triggerRef, triggerProps, hoverCard } =
    useEntityHoverPreview<HTMLButtonElement>(entity, id);
  const resolvedImage = useEntityDisplayImage(
    { entityKind: entity, entityId: id },
    emoji ? null : displayImage,
  );
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-pressed={selected}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          onSelect();
        }}
        {...triggerProps}
        className={cn(
          "inline-flex max-w-full min-w-0 cursor-pointer rounded-chip align-middle outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
          !selected && "text-muted-foreground",
        )}
      >
        <RecordPill
          name={name}
          type={showTypeCode ? recordTypeCode(entity) : null}
          fact={fact ? { text: fact } : null}
          badge={badge}
          state={selected ? "selected" : undefined}
          oneLine
          mark={
            <EntityIdentityMark
              entity={entity}
              id={id}
              name={name}
              displayImage={displayImage ?? resolvedImage}
              emoji={emoji}
              size="pill"
              // The chip's own hover card previews the record.
              preview={false}
            />
          }
        />
      </button>
      {hoverCard}
    </>
  );
}

// ── table ──────────────────────────────────────────────────────────────────

const tableLinkVariants = cva(
  "rounded-chip underline-offset-2 transition-colors outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
  {
    variants: {
      tone: {
        default: "font-normal text-muted-foreground hover:text-primary",
        // Graphite carries hierarchy; cobalt signals interaction. A column of
        // bold cobalt names made every row shout.
        identity: "font-medium text-foreground hover:text-primary",
        mono: "font-mono text-primary",
        muted: "font-medium text-muted-foreground hover:text-foreground",
      },
    },
    defaultVariants: {
      tone: "default",
    },
  },
);

/** USDA lookup routes (not standard entity routes) */
type USDALookupRoute =
  | { to: "/usda/upc/$code"; params: { code: string } }
  | { to: "/usda/ndb/$code"; params: { code: string } };

/**
 * Standard entity detail routes. `params` is the full `EntityDetailParams`
 * union (`{ shortcode }`) for the shortcode-bearing entities, or `{ id }` for
 * `usda-food` — the one entity `EntityDetailRoute` covers whose route
 * (`/usda/$id`) keys on its external `fdc_id` rather than a Cubby shortcode.
 */
type EntityRoute = {
  to: EntityDetailRoute;
  params: EntityDetailParams | { id: string };
};

/**
 * What a plain text link names, declared at every call site: `identity` is a
 * row's own name (beside its image column in a table), `mono` a code, and
 * `muted` a related record's name beside its own mark or emoji. A reference to
 * another record with no mark is none of these; it uses `chip`, which carries
 * one.
 */
type TableLinkRole = "identity" | "mono" | "muted";

type TableLinkBase = {
  children: ReactNode;
  className?: string;
  title?: string;
  ariaLabel?: string;
  state?: LinkProps["state"];
  /** Runs before navigation; `preventDefault()` keeps the page. */
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
} & (USDALookupRoute | EntityRoute);

/**
 * A plain styled link for a table cell. It stops the click so a clickable row
 * never also navigates to its own destination. The chip and avatar variants
 * reuse it untoned around their own mark.
 */
export function TableRefLink({
  to,
  params,
  children,
  className = "",
  title,
  ariaLabel,
  tone,
  state,
  onClick,
}: { tone?: TableLinkRole } & TableLinkBase) {
  return (
    <Link
      className={cn(tableLinkVariants({ tone }), className)}
      to={to}
      params={params}
      state={state}
      title={title}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
    >
      {children}
    </Link>
  );
}

// ── chip ───────────────────────────────────────────────────────────────────

const isHoverPreviewEntity = (
  entity: BrowserRoutedEntity | "usda-food",
): entity is HoverPreviewEntity =>
  hoverPreviewEntities.some((candidate) => candidate === entity);

type ChipRefLinkProps = {
  entity: BrowserRoutedEntity | "usda-food";
  id: string;
  name: string | null;
  /** Hierarchy ancestors of `name`, joined root first with " / ". */
  parent?: string | null;
  bare?: boolean;
  emoji?: string | null;
  displayImage?: ImageUrlSummary | null;
  className?: string;
  shortLabel?: string;
  openInNewTab?: boolean;
  /** The shared part of `name`, drawn muted after the title. */
  qualifier?: string | null;
  /** The record's declared fact, when the reference already carries it. */
  fact?: RecordPillFact | null;
  /** The record no longer exists; `name` is what it was last called. */
  deleted?: boolean;
  /** The merged-away code the caller held; `id` is the surviving record. */
  replaced?: string | null;
  fallback?: ReactNode;
};

/**
 * A link to one record led by the same image-or-icon identity mark as the
 * inline variant: manifest reference values and field-provenance sources
 * share it so a record reads the same wherever it is named. Outside a
 * provider, the entity icon holds the mark's box.
 */
export function ChipRefLink({
  entity,
  id,
  name,
  displayImage,
  emoji,
  bare,
  className,
  shortLabel,
  openInNewTab,
  qualifier,
  fact,
  deleted,
  replaced,
  fallback,
  parent,
}: ChipRefLinkProps) {
  const identityCell = useIdentityCell();
  const identity = bare ?? identityCell;
  const leaf = name ?? id;
  // Inside the floating inspector a plain click opens the record as a crumb.
  const inspectorClick = useInspectorRecordClick();
  const onClick = inspectorClick
    ? (event: React.MouseEvent<HTMLAnchorElement>) =>
        inspectorClick(event, { entity, id, name: leaf })
    : undefined;
  const label = parent ? `${parent} / ${leaf}` : leaf;
  const accessibleLabel = shortLabel
    ? `${shortLabel}: ${label}`
    : !identity && (parent || qualifier)
      ? label
      : undefined;
  // The page's own record is named, not linked: the hop would lead nowhere.
  const current =
    useParams({ strict: false, select: (params) => params.shortcode }) === id;
  const state = deleted ? "deleted" : current ? "current" : undefined;
  const content = identity ? (
    <span className="min-w-0 truncate">{shortLabel ?? label}</span>
  ) : (
    <EntityPill
      entity={entity}
      id={id}
      name={shortLabel ?? leaf}
      parent={parent}
      qualifier={qualifier}
      fact={fact}
      state={state}
      replaced={replaced}
      displayImage={displayImage}
      emoji={emoji}
      fallback={fallback}
      // Inside the hover-card link below, the card owns the preview.
      preview={state || !isHoverPreviewEntity(entity) ? undefined : false}
    />
  );
  if (state && !identity)
    return (
      <span
        className={cn("inline-flex max-w-full min-w-0 align-middle", className)}
        title={deleted ? `Deleted ${entityLabel(entity).toLowerCase()}` : label}
        aria-current={current && !deleted ? "page" : undefined}
      >
        {content}
      </span>
    );
  return isHoverPreviewEntity(entity) ? (
    <PreviewRefLink
      entity={entity}
      id={id}
      title={leaf}
      displayImage={displayImage ?? null}
      showIdentityMark={false}
      className={cn(
        tableLinkVariants({ tone: identity ? "identity" : undefined }),
        "inline-flex max-w-full min-w-0 items-center gap-1 align-middle",
        // A pill is its own affordance: no underline under the chip.
        !identity && "hover:no-underline",
        className,
      )}
      openInNewTab={openInNewTab}
      ariaLabel={accessibleLabel}
      onClick={openInNewTab ? undefined : onClick}
    >
      {content}
    </PreviewRefLink>
  ) : (
    <TableRefLink
      to={entities[entity].routes.detail}
      params={entityDetailParams(id)}
      state={recordOpeningState(id, { title: leaf, image: displayImage })}
      title={label}
      ariaLabel={accessibleLabel}
      tone={identity ? "identity" : undefined}
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1 align-middle",
        !identity && "hover:no-underline",
        className,
      )}
      onClick={openInNewTab ? undefined : onClick}
    >
      {content}
    </TableRefLink>
  );
}

// ── audit ──────────────────────────────────────────────────────────────────

type AuditRefLinkProps = {
  entityKind: Entity;
  entityId: string;
  name?: string | null;
  displayImage: ImageUrlSummary | null;
  compact?: boolean;
  /** Fluid identity with an aligned code column; codes stack on phones. */
  layout?: "inline" | "row";
  className?: string;
};

/**
 * Audit rows already carry public shortcodes. Link them directly instead of
 * sending those shortcodes through a name resolver.
 *
 * The name leads and the code trails as a quiet mono stamp: a feed of rows
 * reading only the entity type and its code told the reader nothing about
 * which thing moved.
 *
 * `name` is optional because resolution can genuinely come back empty — a
 * purchase whose only name-shaped column is unset, or a row whose name source
 * no longer resolves. The type-plus-code shape survives as that fallback.
 */
export function AuditRefLink({
  entityKind,
  entityId,
  name,
  displayImage,
  compact,
  layout = "inline",
  className: classNameProp,
}: AuditRefLinkProps) {
  const label = entityLabel(entityKind);
  const title = name ? `${name} · ${entityId}` : `${label} ${entityId}`;
  // Audit rows carry a name only; the declared fact rides the batched title
  // read that by-id links share, one request per entity for the whole feed.
  const slots = useRecordPillSlots();
  // SAFETY: the skipped placeholder never executes; a title query is typed.
  const declared = useQuery<ReferenceTitle | null>(
    (name &&
    slots.fact &&
    isTitledReferenceEntity(entityKind) &&
    entityRoster[entityKind].recordFact
      ? referenceTitleQueryOptions(entityKind, entityId)
      : { queryKey: ["invalid"] as const, queryFn: skipToken }) as never,
  ).data;
  const content = (
    <>
      {name ? (
        <>
          <RecordPillHost host="feed">
            <EntityPill
              entity={entityKind}
              id={entityId}
              name={name}
              qualifier={declared?.qualifier}
              fact={declared?.fact}
              displayImage={
                displayImage !== undefined
                  ? displayImage
                  : declared?.displayImage
              }
            />
          </RecordPillHost>
          <span className="shrink-0 font-mono text-xs font-medium text-slate">
            {entityId}
          </span>
        </>
      ) : (
        <span className={cn(compact && "truncate")}>
          {label} <span className="font-mono text-xs">{entityId}</span>
        </span>
      )}
    </>
  );

  const className = cn(
    // Fills the ledger row's height on phones so the tap target is the row
    // the reader is aiming at, not the 20px of text inside it.
    "inline-flex min-h-11 min-w-0 items-center gap-2 rounded-chip text-sm font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
    compact && "max-w-48 sm:max-w-72",
    layout === "row" &&
      "grid w-full max-w-full grid-cols-1 justify-items-start gap-x-3 sm:grid-cols-[minmax(0,1fr)_7rem]",
    classNameProp,
  );

  if (!isBrowserRoutedEntity(entityKind)) {
    return (
      <span className={className} title={title}>
        {content}
      </span>
    );
  }

  const link = (
    <Link
      to={entities[entityKind].routes.detail}
      params={entityDetailParams(entityId)}
      className={cn(className, "hover:underline")}
      title={title}
    >
      {content}
    </Link>
  );
  return layout === "row" ? (
    <LazyTooltip content={title}>{link}</LazyTooltip>
  ) : (
    link
  );
}

// ── filter ─────────────────────────────────────────────────────────────────

type EntityListRoute = (typeof entities)[BrowserRoutedEntity]["routes"]["list"];

type FilterRefLinkProps<TTo extends EntityListRoute = EntityListRoute> = {
  to: TTo;
  search?: SearchParamOptions<RegisteredRouter, string, TTo>["search"];
  /** Accessible action text, also shown in the icon display's tooltip. */
  label: string;
  /** Wrap a readable value, or render the secondary filter action beside it. */
  display?: "value" | "icon";
  children?: ReactNode;
  className?: string;
};

/**
 * Navigate from one entity's reusable metadata to the matching filtered list.
 *
 * Read-only facets use `value`, making the displayed text/chip the link.
 * Editable values and entity relationships keep their primary interaction and
 * place the `icon` display beside it instead, so controls are never nested.
 */
export function FilterRefLink<const TTo extends EntityListRoute>({
  to,
  search,
  label,
  display = "icon",
  children,
  className,
}: FilterRefLinkProps<TTo>) {
  const inMenu = useInFactMenu() && display === "icon";
  if (inMenu)
    return (
      <Link
        to={to}
        search={search}
        className="flex min-h-11 items-center gap-2 rounded-sm px-2 text-sm outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring"
      >
        <FilterIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        {label}
      </Link>
    );
  const link = (
    <Link
      to={to}
      search={search}
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        display === "value"
          ? "group/filter inline-flex max-w-full items-center text-primary underline decoration-border/70 decoration-dotted underline-offset-2 transition-colors hover:decoration-primary hover:decoration-solid focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          : "inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-well hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-7",
        className,
      )}
    >
      {display === "value" ? (
        children
      ) : (
        <FilterIcon aria-hidden className="size-3.5" />
      )}
    </Link>
  );

  return display === "value" ? (
    link
  ) : (
    <LazyTooltip content={label}>{link}</LazyTooltip>
  );
}

// ── order ──────────────────────────────────────────────────────────────────

type OrderRefLinkProps = {
  orderUrl: string | null | undefined;
  orderId: string | null | undefined;
  vendorName?: string | null;
};

/**
 * The link out to a vendor's own order page for a purchase's order id.
 *
 * `orderUrl` is derived server-side from the vendor's `orderUrlTemplate`
 * (`purchaseOrderUrl`), so null here means one of: the vendor has no template,
 * the purchase has no order id, or the id is a synthetic import key that no
 * template can resolve. All three render as nothing rather than as a dead link.
 *
 * Deliberately an icon *beside* the id rather than a link *on* it: every
 * surface that shows an order id either edits it inline or sits in a clickable
 * table row, and both of those own the click on the text itself.
 */
export function OrderRefLink({
  orderUrl,
  orderId,
  vendorName,
}: OrderRefLinkProps) {
  if (!orderUrl) return null;
  return (
    <ExternalLinkIcon
      href={orderUrl}
      label={`Open order ${orderId ?? ""} at ${vendorName ?? "the vendor"}`.trim()}
    />
  );
}
