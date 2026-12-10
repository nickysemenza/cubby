import type { Entity } from "@cubby/schemas/entity";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUpRight";
import { Link } from "@tanstack/react-router";
import pluralize from "pluralize";
import { type ReactNode, useMemo } from "react";
import { match } from "ts-pattern";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  type EntityDetailRoute,
  browserEntityDetailLink,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { Image } from "~/ui/domain/image";
import { Description } from "~/ui/primitives/description";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { DetailSpecPlateLoading } from "~/ui/primitives/loading-skeletons";
import { Row } from "~/ui/surfaces/row";
import { Well } from "~/ui/surfaces/sunroom";

import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "../entity-media/entity-display-images";
import { NutrientsSummary } from "../presentation/nutrients-summary";

// The single "manifest" hovercard renderer. Every entity preview is expressed
// as a declarative ManifestCardProps (built by a per-entity toXCard spec) and
// rendered here — shared header (icon · name · Open · type tag · identity),
// a navigation cross-link strip, then a body of declarative blocks. Mirrors the
// Problems page (one ProblemSection renderer + per-type renderItem shapes).

// ── Declarative shape ───────────────────────────────────────────────────────

type CrossLinkSearchValue =
  | string
  | number
  | boolean
  | null
  | readonly string[]
  | readonly number[];

type CrossLink = {
  to: EntityDetailRoute;
  // `{ id }` covers usda-food — the one detail route that stays keyed on
  // something other than a shortcode (`String(fdc_id)`); every other entity's
  // route wants `{ shortcode }` containing its canonical public id.
  params: { id: string } | { shortcode: string };
  search?: Readonly<Record<string, CrossLinkSearchValue>>;
  /** Leading icon — the target entity's icon (or a view icon for self-views). */
  icon?: ReactNode;
  label: string;
};

export type BodyBlock =
  | { kind: "thumb"; url: string }
  | { kind: "nutrients"; nutrients: Record<string, number>; label?: string }
  | {
      kind: "stats";
      stats: { label: string; value: ReactNode; caption?: string }[];
      layout?: "grid" | "list";
    }
  | {
      kind: "products";
      products: {
        id: string;
        name: string;
        brandName: string | null;
      }[];
    }
  | {
      kind: "quality";
      statusLabel: string;
      gapCount: number;
      dense?: boolean;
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
  crossLinks?: CrossLink[];
  body?: BodyBlock[];
  /** Inspector headers already own the canonical detail action. */
  showOpenAction?: boolean;
  /** Inspector headers own the record identity; keep the body facts only. */
  showIdentityHeader?: boolean;
};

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
                    aria-label="Open"
                    className={openIcon}
                  >
                    <ArrowUpRightIcon className="size-3.5" />
                  </Link>
                ) : null}
                <span className="rounded-sm bg-muted px-2 py-px text-xs font-medium text-muted-foreground">
                  {tag}
                </span>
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
      {crossLinks && crossLinks.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-y border-dashed border-border/60 py-2 text-xs">
          {crossLinks.map((cl) => (
            <Link
              key={cl.label}
              to={cl.to}
              params={cl.params}
              // SAFETY: each cross-link owns a matching route/search pair;
              // their heterogeneous union loses that correlation here.
              // TanStack can't statically validate search across a route union.
              search={cl.search as never}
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

function SectionLabel({ children }: { children: ReactNode }) {
  return <Eyebrow as="span">{children}</Eyebrow>;
}

function BodyBlockView({ block }: { block: BodyBlock }) {
  const productRefs = useMemo(
    () =>
      block.kind === "products"
        ? block.products.slice(0, 4).map((product) => ({
            entityKind: "product" as const,
            entityId: product.id,
          }))
        : [],
    [block],
  );
  const displayImages = useEntityDisplayImages(productRefs);
  return match(block)
    .with({ kind: "thumb" }, (b) => (
      <Image
        preview={false}
        src={b.url}
        alt=""
        displayWidth={300}
        className="h-24 w-full rounded-md border border-border bg-card object-contain"
      />
    ))
    .with({ kind: "nutrients" }, (b) => (
      <div className="flex flex-col gap-1">
        <SectionLabel>{b.label ?? "Per 100g"}</SectionLabel>
        <NutrientsSummary nutrients={b.nutrients} dense />
      </div>
    ))
    .with({ kind: "stats" }, (b) =>
      b.layout === "list" ? (
        <dl className="divide-y divide-border/60 rounded-sm border border-border/70 bg-card/60 px-2.5 text-xs">
          {b.stats.map((s) => (
            <div
              key={s.label}
              className="flex items-baseline justify-between gap-3 py-1.5"
            >
              <dt className="shrink-0 text-muted-foreground">{s.label}</dt>
              <dd className="min-w-0 text-right font-medium text-foreground tabular-nums">
                {s.value}
                {s.caption && (
                  <span className="ml-1 font-mono text-2xs font-normal text-muted-foreground">
                    {s.caption}
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
          {b.stats.map((s) => (
            <div key={s.label} className="flex min-w-0 flex-col">
              <SectionLabel>{s.label}</SectionLabel>
              <span className="truncate text-xs font-medium tabular-nums">
                {s.value}
              </span>
              {s.caption && (
                <span className="font-mono text-2xs text-muted-foreground">
                  {s.caption}
                </span>
              )}
            </div>
          ))}
        </div>
      ),
    )
    .with({ kind: "quality" }, (b) => (
      <Well
        className={
          b.dense
            ? "flex items-center justify-between gap-2 px-2 py-1 text-2xs text-foreground-secondary"
            : "flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-foreground-secondary"
        }
      >
        <span>
          Data quality ·{" "}
          <span className="font-medium text-foreground">{b.statusLabel}</span>
        </span>
        <span
          className={
            b.gapCount > 0
              ? "font-mono font-semibold text-warning-ink"
              : "font-mono text-positive"
          }
        >
          {b.gapCount > 0 ? countLabel(b.gapCount, "gap") : "No gaps"}
        </span>
      </Well>
    ))
    .with({ kind: "products" }, (b) => (
      <div className="flex flex-col gap-1">
        <SectionLabel>{pluralize("Product", b.products.length)}</SectionLabel>
        <div className="flex flex-col gap-1">
          {b.products.slice(0, 4).map((p) => (
            <EntityRefLink
              displayImage={
                displayImages[
                  entityDisplayImageKey({
                    entityKind: "product",
                    entityId: p.id,
                  })
                ] ?? null
              }
              key={p.id}
              entity="product"
              data={p}
            />
          ))}
          {b.products.length > 4 && (
            <Description as="span" size="2xs">
              +{b.products.length - 4} more
            </Description>
          )}
        </div>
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
      {label} (deleted)
    </span>
  );
}
