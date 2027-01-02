import type { Entity } from "@cubby/schemas/entity";
import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";
import { match } from "ts-pattern";

import {
  type EntityDetailRoute,
  browserEntityDetailLink,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { Image } from "~/ui/domain/image";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Badge } from "~/ui/primitives/badge";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { DetailSpecPlateLoading } from "~/ui/primitives/loading-skeletons";
import { Row } from "~/ui/surfaces/row";

import {
  KEY_NUTRIENTS,
  NutrientsSummary,
} from "../presentation/nutrients-summary";

// The single "manifest" hovercard renderer. Every entity preview is expressed
// as a declarative ManifestCardProps (built by a per-entity toXCard spec) and
// rendered here — shared header (icon · name · Open · type tag · identity),
// a navigation cross-link strip, then a body of declarative blocks. Mirrors the
// Problems page (one ProblemSection renderer + per-type renderItem shapes).

// ── Declarative shape ───────────────────────────────────────────────────────

type CrossLink = {
  to: EntityDetailRoute;
  // `{ id }` covers usda-food — the one detail route that stays keyed on
  // something other than a shortcode (`String(fdc_id)`); every other entity's
  // route wants `{ shortcode }` containing its canonical public id.
  params: { id: string } | { shortcode: string };
  /** Leading icon — the target entity's icon (or a view icon for self-views). */
  icon?: ReactNode;
  label: string;
};

export type ManifestStat = {
  label: string;
  /** A muted, decorative attribute glyph leading the label. */
  icon?: ReactNode;
  value: ReactNode;
  caption?: string;
  /** Spans both columns in the compact grid so multi-chip or partial values never leave a blank half-row beside them. */
  fullWidth?: boolean;
};

export type BodyBlock =
  | { kind: "thumb"; url: string }
  | { kind: "nutrients"; nutrients: Record<string, number>; label: string }
  | {
      kind: "stats";
      stats: ManifestStat[];
      layout?: "grid" | "list";
    }
  | {
      kind: "quality";
      statusLabel: string;
      score: number | null;
      /** Each open gap by its check's name. */
      gaps: readonly string[];
    };

export type ManifestCardProps = {
  /** Drives the Open link's route via the entities registry. */
  entity: Entity;
  /** `id` param for the Open link. */
  routeParam: string;
  icon: ReactNode;
  name: string;
  tag: string;
  identity?: ReactNode;
  source?: ReactNode;
  crossLinks?: CrossLink[];
  body?: BodyBlock[];
  /** Inspector headers already own the canonical detail action. */
  showOpenAction?: boolean;
  /** Inspector headers own the record identity; keep the body facts only. */
  showIdentityHeader?: boolean;
};

const MAX_GAP_NAMES = 3;
const actionLink =
  "inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-primary hover:underline";
const openIcon =
  "shrink-0 text-primary transition-colors hover:text-primary/70";

export function ManifestCard({
  entity,
  routeParam,
  icon,
  name,
  tag,
  identity,
  source,
  crossLinks,
  body,
  showOpenAction = true,
  showIdentityHeader = true,
}: ManifestCardProps) {
  return (
    <div className="flex flex-col gap-2">
      {showIdentityHeader ? (
        <Row align="start" gap="sm">
          <span
            className="mt-0.5 shrink-0 self-start" /* tight: icon optical-align nudge */
          >
            {icon}
          </span>
          <div className="min-w-0 flex-1">
            <Row align="start" gap="sm">
              <span className="min-w-0 flex-1 font-heading text-sm leading-tight font-medium">
                {name}
              </span>
              <Row align="center" gap="sm" className="mt-px shrink-0">
                {showOpenAction && isBrowserRoutedEntity(entity) ? (
                  <Link
                    {...browserEntityDetailLink(entity, routeParam)}
                    aria-label={`Open ${name}`}
                    className={openIcon}
                  >
                    <OpenIcon className="size-3.5" />
                  </Link>
                ) : null}
                <Badge variant="secondary" size="sm">
                  {tag}
                </Badge>
              </Row>
            </Row>
            {identity && (
              <Row
                align="center"
                gap="sm"
                className="mt-1 text-xs text-muted-foreground"
              >
                {identity}
              </Row>
            )}
          </div>
        </Row>
      ) : null}
      {source}
      {crossLinks && crossLinks.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs [overflow-wrap:anywhere]">
          {crossLinks.map((cl) => (
            <Link
              key={cl.label}
              to={cl.to}
              params={cl.params}
              className={actionLink}
            >
              {cl.icon}
              {cl.label}
            </Link>
          ))}
        </div>
      )}
      {body?.map((block, index) => (
        <BodyBlockView
          // oxlint-disable-next-line react/no-array-index-key -- Manifest body blocks are a fixed positional presentation list without stable ids.
          key={index}
          block={block}
        />
      ))}
    </div>
  );
}

// ── Body blocks ─────────────────────────────────────────────────────────────

/**
 * Pairs half-width stats cleanly in the 2-column grid before flushing any
 * intervening full-width stat, keeping DOM and visual reading order aligned
 * without leaving blank half-column voids beside multi-chip rows.
 */
function packGridStats(stats: readonly ManifestStat[]): ManifestStat[] {
  const ordered: ManifestStat[] = [];
  const deferredFullWidth: ManifestStat[] = [];
  let openSlot = false;

  for (const stat of stats) {
    if (stat.fullWidth) {
      if (openSlot) {
        deferredFullWidth.push(stat);
      } else {
        ordered.push(stat);
      }
      continue;
    }
    ordered.push(stat);
    openSlot = !openSlot;
    if (!openSlot && deferredFullWidth.length > 0) {
      ordered.push(...deferredFullWidth);
      deferredFullWidth.length = 0;
    }
  }

  if (deferredFullWidth.length > 0) {
    ordered.push(...deferredFullWidth);
  }
  return ordered;
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <Eyebrow as="span">{children}</Eyebrow>;
}

function BodyBlockView({ block }: { block: BodyBlock }) {
  return match(block)
    .with({ kind: "thumb" }, (b) => (
      <Image
        preview={false}
        src={b.url}
        alt=""
        displayWidth={300}
        className="h-24 w-full rounded-md object-contain"
      />
    ))
    .with({ kind: "nutrients" }, (b) =>
      KEY_NUTRIENTS.some(({ code }) => (b.nutrients[code] ?? 0) > 0) ? (
        <div className="flex flex-col gap-1">
          <SectionLabel>{b.label}</SectionLabel>
          <NutrientsSummary nutrients={b.nutrients} />
        </div>
      ) : null,
    )
    .with({ kind: "stats" }, (b) => (
      <FactsDensityProvider density="compact">
        {b.layout === "list" ? (
          <Facts layout="list" facts={b.stats} />
        ) : (
          <RecordPillHost host="strip">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
              {packGridStats(b.stats).map((s) => (
                <div
                  key={s.label}
                  data-full-width={s.fullWidth ? "true" : undefined}
                  className={cn(
                    "flex min-w-0 flex-col gap-0.5",
                    s.fullWidth && "col-span-2",
                  )}
                >
                  <SectionLabel>
                    <span className="inline-flex min-w-0 items-center gap-1">
                      {s.icon ? (
                        <span
                          aria-hidden="true"
                          className="inline-flex shrink-0 items-center text-muted-foreground/80 [&_svg]:size-3 [&_svg]:text-current"
                        >
                          {s.icon}
                        </span>
                      ) : null}
                      <span className="truncate">{s.label}</span>
                    </span>
                  </SectionLabel>
                  <div
                    className={cn(
                      "min-w-0 text-xs font-medium tabular-nums",
                      !s.fullWidth && "truncate",
                    )}
                  >
                    {s.value}
                  </div>
                  {s.caption && (
                    <span className="font-mono text-2xs text-muted-foreground">
                      {s.caption}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </RecordPillHost>
        )}
      </FactsDensityProvider>
    ))
    .with({ kind: "quality" }, (b) => (
      <div className="grid gap-0.5 border-t border-border pt-1.5 text-xs">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-muted-foreground">Quality</span>
          <span className="tabular-nums">
            {b.score === null ? null : (
              <span className="font-mono text-foreground-strong">
                {b.score}/100 ·{" "}
              </span>
            )}
            <span
              className={
                b.gaps.length > 0 ? "text-warning-ink" : "text-muted-foreground"
              }
            >
              {b.statusLabel}
            </span>
          </span>
        </div>
        {b.gaps.length > 0 ? (
          <p className="text-muted-foreground">
            Open: {b.gaps.slice(0, MAX_GAP_NAMES).join(", ")}
            {b.gaps.length > MAX_GAP_NAMES
              ? ` +${b.gaps.length - MAX_GAP_NAMES} more`
              : null}
          </p>
        ) : null}
      </div>
    ))
    .exhaustive();
}

// ── Shared bits used by per-entity specs / fetch wrappers ────────────────────

export function PreviewLoading() {
  return <DetailSpecPlateLoading label="Loading record…" />;
}

export function PreviewDeleted({ label }: { label: string }) {
  return (
    <span className="text-sm text-muted-foreground italic">
      {fillCopy(SHARED_COPY.recordPreview.deleted, { label })}
    </span>
  );
}

/**
 * Compact identity header shown above loading, deleted, or failed preview
 * bodies so a preview never drops what the link already told the user.
 */
export function PreviewIdentityHeader({
  icon,
  title,
  tag,
}: {
  icon: ReactNode;
  title: string;
  tag: string;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <div className="mt-0.5 shrink-0">{icon}</div>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium text-foreground-strong">
          {title}
        </span>
        <span className="text-xs text-muted-foreground">{tag}</span>
      </div>
    </div>
  );
}
