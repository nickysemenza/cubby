import { entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  detailBreadcrumbSchema,
  type DetailBreadcrumb as DetailBreadcrumbProjection,
} from "@cubby/schemas/entity-detail-summary";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityRouteLink } from "~/entity/components/entity-ref-link";
import { entityHeroWhen } from "~/entity/display/entity-display";
import {
  entities,
  entityDetailParams,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { useRecordSequence } from "~/entity/entity-detail/record-sequence";
import { ImageChainPopover } from "~/entity/fields/explanation/image-chain";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { hubForRoute, hubTabForPath } from "~/entity/navigation/hubs";
import { getEntityNavGroup } from "~/entity/navigation/nav-items";
import { RecordTitle } from "~/entity/page/record-title";
import { readPathValue } from "~/entity/read-path";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { useHouseholdToday } from "~/lib/use-household-today";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  domainForEntity,
  domainWayfinding,
  type WayfindingDomain,
} from "~/ui/surfaces/domain-wayfinding";
import { PageHeader } from "~/ui/surfaces/page-header";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";

/** Whether a date or instant falls after the household's `today`. */
function isAfterToday(value: unknown, today: string): boolean {
  const raw = value instanceof Date ? value.toISOString() : value;
  if (typeof raw !== "string" || raw === "") return false;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(raw)) return raw > today;
  const instant = new Date(raw);
  return (
    !Number.isNaN(instant.getTime()) && householdLocalDate(instant) > today
  );
}

/**
 * The declared `hero.when`, labelled in the date's tense: its `futureLabel`
 * while the date is still ahead of the household's today ("Planned"), its
 * `label` from that day on ("Eaten"). Before the clock mounts (server render)
 * it reads the declared `label`.
 */
function useHeroWhen(entity: Entity, record: object | null) {
  const queryClient = useQueryClient();
  const today = useHouseholdToday();
  if (record === null) return null;
  const when = entityHeroWhen(queryClient, entity, record);
  const declared: {
    field: string;
    label?: string;
    futureLabel?: string;
  } | null = entityMetadata(queryClient, entity).summary.detail.hero.when;
  if (when === null || !declared?.futureLabel || today === undefined)
    return when;
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === declared.field,
  );
  const value = readPathValue(
    record,
    field?.display.readPath ?? field?.readKey ?? declared.field,
  );
  return isAfterToday(value, today)
    ? { ...when, label: declared.futureLabel }
    : when;
}

/** Authored action hierarchy for a record header. */
export interface DetailHeroActions {
  /** The single action that should remain visible on every viewport. */
  primary?: ReactNode;
  /**
   * One workflow action and overflow. The caller owns their availability and
   * dialogs; the header supplies wrapping without a second popover.
   */
  secondary?: ReactNode;
}

export interface DetailWayfinding {
  label: string;
  domain: WayfindingDomain | null;
}

const detailRawDataSchema = z
  .object({
    createdAt: z.union([z.string(), z.date()]).optional(),
    breadcrumb: detailBreadcrumbSchema.optional(),
  })
  .passthrough();

function Separator() {
  return <span aria-hidden>/</span>;
}

/**
 * `Pantry / Products / Garage / Shelf B / 4K7M`: the entity's domain (or nav
 * group), its plural label linking back to the list, the record's projected
 * `breadcrumb`, and the copyable code as the current leaf. The code repeats in
 * the facts line below `md`, so the trail hides it there.
 */
function DetailBreadcrumb({
  entity,
  heroNo,
  wayfinding,
  crumbs,
}: {
  entity: Entity;
  heroNo?: string;
  wayfinding?: DetailWayfinding;
  crumbs: DetailBreadcrumbProjection;
}) {
  if (!isBrowserRoutedEntity(entity)) return null;
  const def = entities[entity];
  const domain = wayfinding ? wayfinding.domain : domainForEntity(entity);
  // A record under a hub leads with a link to the hub; when the hub opens on
  // this list, that link is the list crumb too.
  const hub = hubForRoute(String(def.routes.list));
  const listIsHubRoot = hub?.tabs[0].to === def.routes.list;
  const rawLeadingLabel =
    wayfinding?.label ??
    (domain
      ? domainWayfinding(domain).label
      : getEntityNavGroup(entity)?.label);
  const leadingLabel =
    !hub && rawLeadingLabel === def.pluralLabel ? undefined : rawLeadingLabel;
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex flex-wrap items-center gap-x-1 gap-y-1"
    >
      {hub ? (
        <Link
          to={hub.tabs[0].to}
          className={cn(
            "hover:text-foreground",
            listIsHubRoot && !heroNo
              ? "text-foreground"
              : "text-muted-foreground",
          )}
        >
          {hub.label}
        </Link>
      ) : (
        leadingLabel && <span>{leadingLabel}</span>
      )}
      {!listIsHubRoot && (
        <>
          {(hub || leadingLabel) && <Separator />}
          <Link
            to={def.routes.list}
            className={cn(
              "hover:text-foreground",
              heroNo ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {def.pluralLabel}
          </Link>
        </>
      )}
      {crumbs.map((crumb) => {
        const parsed = entitySchema.safeParse(crumb.entity);
        return (
          <span key={crumb.id} className="inline-flex items-center gap-x-1">
            <Separator />
            {parsed.success && isBrowserRoutedEntity(parsed.data) ? (
              <EntityRouteLink
                to={entities[parsed.data].routes.detail}
                params={entityDetailParams(crumb.id)}
                tone="muted"
                className="font-normal"
              >
                {crumb.name}
              </EntityRouteLink>
            ) : (
              <span>{crumb.name}</span>
            )}
          </span>
        );
      })}
      {heroNo && (
        <span className="inline-flex items-center gap-x-1 max-md:hidden">
          <Separator />
          <CopyableShortcode
            code={heroNo}
            className="min-h-11 font-mono text-muted-foreground md:min-h-0"
          />
        </span>
      )}
    </nav>
  );
}

interface DetailPageHeaderProps {
  entity: Entity;
  wayfinding?: DetailWayfinding | false;
  title: ReactNode;
  /** Raw record used for the declared `hero.when` and added-date facts. */
  rawData?: unknown;
  /** Reference code shown in the breadcrumb (e.g. the product shortcode). */
  heroNo?: string;
  /** Beside the title: the kind tag, then the record's state once. */
  status?: ReactNode;
  /** Under the title band: the declared lines and AI summary. */
  summary?: ReactNode;
  heroActions?: DetailHeroActions;
  /** Identity thumbnail; the full gallery stays in the Images section. */
  heroImages?: Array<{ id: string; url: string; filename: string }>;
  /** Canonical cover when this record has no local gallery image. */
  heroDisplayImage?: ImageUrlSummary | null;
}

/** A record's identity: breadcrumb, title, kind and state, actions, then its declared lines. */
export function DetailPageHeader({
  entity,
  wayfinding,
  title,
  rawData,
  heroNo,
  status,
  summary,
  heroActions,
  heroImages,
  heroDisplayImage,
}: DetailPageHeaderProps) {
  useEntityMetadata(entity);
  const parsedRawData = detailRawDataSchema.safeParse(rawData);
  const createdAt = parsedRawData.success
    ? parsedRawData.data.createdAt
    : undefined;
  const validCreatedAt =
    createdAt !== undefined && !Number.isNaN(new Date(createdAt).getTime());
  const when = useHeroWhen(
    entity,
    parsedRawData.success ? parsedRawData.data : null,
  );
  const cover = heroImages?.[0];
  // One line with the trail: the code leads below `md`, where the trail hides
  // it, and every later fact carries its own separator, so none can orphan one.
  const crumbFacts = (
    <>
      {heroNo && (
        <span className="md:hidden">
          <CopyableShortcode
            code={heroNo}
            className="min-h-11 font-mono text-foreground md:min-h-0"
          />
        </span>
      )}
      {when && (
        <span className="min-w-0 truncate md:before:me-1 md:before:content-['·']">
          {when.label}{" "}
          <strong className="font-semibold text-foreground">
            {when.value}
          </strong>
        </span>
      )}
      {validCreatedAt && (
        <span className="min-w-0 truncate md:before:me-1 md:before:content-['·']">
          {when ? "added " : "Added "}
          <DateDisplay timestamp={createdAt} />
        </span>
      )}
    </>
  );
  const actions =
    heroActions?.primary || heroActions?.secondary ? (
      <>
        {heroActions.primary}
        {heroActions.secondary}
      </>
    ) : undefined;
  return (
    <>
      <PageHeader
        layout="stacked"
        data-testid="detail-spec-plate"
        // The title row stays in view as a 40px band: the header sticks at minus
        // its crumb row, which scrolls away. Portaled editors sit above z-20.
        className={cn(
          "-mx-2 bg-card px-2 pb-1.5 md:sticky md:top-[calc(var(--app-chrome-top)-var(--record-crumb-height))] md:z-20 md:-mx-4 md:px-4",
          "border-b border-border",
        )}
        breadcrumb={
          wayfinding !== false ? (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1 md:mb-1 md:h-(--record-crumb-height) md:flex-nowrap md:overflow-hidden md:whitespace-nowrap">
              <DetailBreadcrumb
                entity={entity}
                heroNo={heroNo}
                wayfinding={wayfinding}
                crumbs={
                  (parsedRawData.success && parsedRawData.data.breadcrumb) || []
                }
              />
              {crumbFacts}
            </span>
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1 md:mb-1 md:h-(--record-crumb-height)">
              {crumbFacts}
            </span>
          )
        }
        media={
          heroNo && (cover || heroDisplayImage) ? (
            <ImageChainPopover entity={entity} id={heroNo}>
              <EntityCover
                images={
                  heroImages?.length
                    ? heroImages
                    : heroDisplayImage
                      ? [heroDisplayImage]
                      : []
                }
                entity={entity}
                alt="Record cover"
                size={28}
              />
            </ImageChainPopover>
          ) : undefined
        }
        title={title}
        status={status}
        actions={actions}
      />
      {summary}
    </>
  );
}

/**
 * A record page's identity row. The breadcrumb leads, with the step to the
 * record's neighbours in the list the member came from. Then the cover beside
 * the title, the mono code, kind and state, with the commands on the right,
 * and one muted context line under the title. It scrolls with the page.
 */
export function RecordTitleBar({
  entity,
  wayfinding,
  title,
  rawData,
  heroNo,
  status,
  summary,
  heroActions,
  heroImages,
  heroDisplayImage,
}: DetailPageHeaderProps) {
  const metadata = useEntityMetadata(entity);
  const sequence = useRecordSequence(entity, heroNo ?? "");
  const parsed = detailRawDataSchema.safeParse(rawData);
  const when = useHeroWhen(entity, parsed.success ? parsed.data : null);
  const cover = heroImages?.[0];
  const noun = metadata.summary.singular.toLocaleLowerCase();
  return (
    <header
      data-slot="record-identity"
      data-testid="detail-spec-plate"
      className="min-w-0 space-y-1.5"
    >
      {wayfinding !== false || sequence ? (
        <div className="flex min-h-6 min-w-0 items-center gap-2 text-xs/4 text-muted-foreground">
          {wayfinding !== false ? (
            <div className="min-w-0 flex-1">
              <DetailBreadcrumb
                entity={entity}
                wayfinding={wayfinding}
                crumbs={(parsed.success && parsed.data.breadcrumb) || []}
              />
            </div>
          ) : null}
          {sequence ? (
            <div
              data-record-stepper
              className="ms-auto flex shrink-0 items-center gap-1.5 print:hidden"
            >
              <PrevNextButtons
                compact
                previous={{
                  label: `Previous ${noun}`,
                  shortcut: "[",
                  disabled: !sequence.previous,
                  onClick: () => sequence.go(-1),
                }}
                next={{
                  label: `Next ${noun}`,
                  shortcut: "]",
                  disabled: !sequence.next,
                  onClick: () => sequence.go(1),
                }}
              >
                <span className="font-mono tabular-nums">
                  {formatCount(sequence.index + 1)} of{" "}
                  {formatCount(sequence.total)}
                </span>
              </PrevNextButtons>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
        {heroNo && (cover || heroDisplayImage) ? (
          <ImageChainPopover entity={entity} id={heroNo}>
            <EntityCover
              images={
                heroImages?.length
                  ? heroImages
                  : heroDisplayImage
                    ? [heroDisplayImage]
                    : []
              }
              entity={entity}
              alt="Record cover"
              size={56}
            />
          </ImageChainPopover>
        ) : null}
        <div className="min-w-0 flex-1 basis-64 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <RecordTitle>{title}</RecordTitle>
            {heroNo || status ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                {heroNo ? (
                  <CopyableShortcode
                    code={heroNo}
                    className="relative min-h-(--pill-height) rounded-full bg-muted px-2 font-mono text-muted-foreground after:absolute after:inset-x-0 after:-inset-y-2.5 after:content-['']"
                  />
                ) : null}
                {status}
              </div>
            ) : null}
          </div>
          {/* One context line: the declared time, then the caller's line.
              A caller's block content takes its own row with `basis-full`. */}
          {when || summary ? (
            <div
              data-record-context
              className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs/4 text-muted-foreground"
            >
              {when ? (
                <span className="min-w-0 truncate">
                  {when.label}{" "}
                  <strong className="font-medium text-foreground">
                    {when.value}
                  </strong>
                </span>
              ) : null}
              {summary}
            </div>
          ) : null}
        </div>
        {heroActions?.primary || heroActions?.secondary ? (
          <div
            data-record-commands
            className="flex max-w-full flex-wrap items-center gap-1 print:hidden"
          >
            {heroActions.primary}
            {heroActions.secondary}
          </div>
        ) : null}
      </div>
    </header>
  );
}

interface ListPageHeaderProps {
  title: ReactNode;
  /** The page's parent (domain or owning list), as a breadcrumb leaf. */
  eyebrow?: ReactNode;
  entity?: Entity;
  actions?: ReactNode;
  /**
   * True filtered record count, reported by a list via `usePageCount`.
   * `undefined` renders nothing until the client reports it.
   */
  count?: number;
  /**
   * `workbench`: a durable operating surface whose band hosts the page-level
   * table's query tools (portaled into `data-workbench-*` targets) and stays
   * mounted while the body swaps renderers.
   */
  chrome: "hero" | "workbench";
  /** A hero title on a full-bleed page shares the body's standard gutter. */
  gutter?: boolean;
  /** View/mode control beside the workbench query tools. */
  controls?: ReactNode;
  /** Phone route titles live in the contextual bar unless the page opts in. */
  mobileTitleVisible?: boolean;
}

/** A list or tool page's identity: title with its count, tools and actions. */
export function ListPageHeader({
  gutter = false,
  title,
  eyebrow,
  entity,
  actions,
  count,
  chrome,
  controls,
  mobileTitleVisible = false,
}: ListPageHeaderProps) {
  // "N products", never "N of M": no unfiltered total is read, so the count
  // always describes the current (possibly filtered) cohort.
  const facts =
    count !== undefined
      ? [
          <span key="count">
            <strong>{formatCount(count)}</strong>
            {entity && isBrowserRoutedEntity(entity)
              ? ` ${entities[entity].pluralLabel.toLocaleLowerCase()}`
              : null}
          </span>,
        ]
      : undefined;
  // On a hub tab the shell's hub row names the hub; the page keeps its own
  // title as a visually hidden H1.
  const onHubTab = useLocation({
    select: (location) => hubTabForPath(location.pathname) !== undefined,
  });
  const heading = onHubTab ? undefined : title;
  const hiddenHeading = onHubTab ? <h1 className="sr-only">{title}</h1> : null;
  const breadcrumb =
    eyebrow != null && !onHubTab ? <span>{eyebrow}</span> : undefined;
  if (chrome === "workbench") {
    // The list's saved-view tabs; collapsed when the entity declares none.
    // Under a hub row they lead the tools row instead of adding a third row.
    const viewTabs = (
      <div
        data-workbench-tabs
        className={cn(
          "flex min-w-0 empty:hidden",
          onHubTab ? "-my-2 self-stretch max-md:basis-full" : "-mb-2",
        )}
      />
    );
    return (
      <div
        data-workbench-band
        className="border-b border-border bg-card px-2 py-2 max-md:sticky max-md:top-[var(--app-chrome-top)] max-md:z-20 md:px-4"
      >
        {hiddenHeading}
        <PageHeader
          layout="inline"
          title={heading}
          breadcrumb={breadcrumb}
          facts={facts}
          lead={onHubTab ? viewTabs : undefined}
          tools={
            // Phone: the view control wraps under the search.
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <div
                className="flex min-w-0 flex-1 items-center gap-1.5 max-md:basis-full"
                data-workbench-utilities
              />
              {controls && <div className="shrink-0">{controls}</div>}
            </div>
          }
          actions={
            <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain">
              <div data-workbench-actions className="contents" />
              {actions}
            </div>
          }
          below={onHubTab ? undefined : viewTabs}
        />
      </div>
    );
  }
  // Keep the old header's spacing below the hub row on desktop.
  if (onHubTab && !actions && !facts)
    return (
      <>
        {hiddenHeading}
        <div aria-hidden="true" className="h-3 max-md:hidden" />
      </>
    );
  return (
    <>
      {hiddenHeading}
      <PageHeader
        layout="inline"
        title={heading}
        breadcrumb={breadcrumb}
        facts={facts}
        actions={actions}
        className={cn(
          "mb-3",
          gutter && "px-2 pt-2 md:px-4",
          !mobileTitleVisible && !actions && "max-md:hidden",
          !mobileTitleVisible &&
            "max-md:[&_[data-slot=page-header-identity]]:sr-only",
        )}
      />
    </>
  );
}
