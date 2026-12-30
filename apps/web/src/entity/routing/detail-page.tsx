import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { UseQueryOptions } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  notFound,
  useLocation,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { z } from "zod";

import { entities } from "~/entity/entities";
import { type GenericDetailEntity } from "~/entity/entity-detail/detail-record";
import {
  GenericEntityDetail,
  ProvisionalEntityDetail,
} from "~/entity/entity-detail/generic-entity-detail";
import { readRecordField } from "~/entity/entity-references";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import { Page } from "~/entity/page/page";
import { findCachedListRow } from "~/entity/routing/detail-loader";
import { useDetailTitle } from "~/lib/hooks/use-document-title";
import { QueryRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

/**
 * The `$shortcode` page bodies every entity detail route shares, as factories.
 *
 * Same splitter contract as `./list-page`: build components only, bind each to
 * a module-level const, and reference that identifier from the literal
 * `createFileRoute(...)` options object's splittable properties:
 *
 * ```tsx
 * const VendorDetailPage = detailPage({ … });
 * const VendorNotFound = notFoundPage("vendor");
 * export const Route = createFileRoute("/_authenticated/vendors/$shortcode")({
 *   loader: …,                         // grouped with component in one lazy chunk
 *   notFoundComponent: VendorNotFound, // split
 *   component: VendorDetailPage,       // split
 * });
 * ```
 *
 * Kept apart from `./list-page` so the generic detail page and its sections
 * never ride into a list route's closure. Loader-time code belongs in
 * `./detail-loader`.
 */

/**
 * Structural view of an entity detail `queryOptions()` result.
 *
 * The concrete transport query options are not assignable to react-query's
 * `UseQueryOptions`, so the read below takes a cast — the same boundary
 * technique as `entity-contracts.ts`'s standard contract. The record's own type
 * is still recovered exactly, by resolving `queryFn` on the concrete return
 * type rather than inferring through it: React Query hides that signature behind an
 * `Exclude<…>` conditional, which is a non-inferrable position.
 */
type DetailQueryFactory = (shortcode: string) => {
  queryKey: readonly unknown[];
  queryFn?: (...args: never[]) => DetailQueryValue;
};

/** Query payloads are parsed by each entity operation before reaching a page. */
type DetailQueryValue = object | null;

/** The non-null record a detail query resolves to. */
type DetailRecord<TQuery extends DetailQueryFactory> = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<TQuery>["queryFn"]>>>
>;

interface DetailPageOptions<TQuery extends DetailQueryFactory> {
  /** The entity the route serves; the generated routes name it. */
  entity?: BrowserRoutedEntity;
  /**
   * The record's query — the same one the route's loader prefetches, so this
   * read is a cache hit on SSR and streams behind a provisional hero on client
   * navigation when a cached list row is available.
   */
  query: TQuery;
  /**
   * The loaded record's page body. Declared after `query` on purpose: a
   * context-sensitive callback contributes no inference candidate, so `TQuery`
   * has to be fixed by the property above before this one is checked — order
   * it first and `data` degrades to the constraint's `unknown`.
   *
   * Omitted by the generated routes: with `entity` set, the body is the
   * generic detail page rendered from the manifest.
   */
  render?: (data: DetailRecord<TQuery>, shortcode: string) => ReactNode;
  /**
   * Document title for the loaded record; the shortcode is the fallback.
   * Omitted by the generated routes: `entity`'s `titleField` is read.
   */
  title?: (data: DetailRecord<TQuery>) => string | null | undefined;
}

const recordTitle = z.string().nullish();
const identifiedRecord = z.object({ id: z.string() });

/** The `$shortcode` detail body: render a provisional hero while pending on client, or the authoritative record. */
export function detailPage<TQuery extends DetailQueryFactory>({
  entity,
  query,
  render = (data, shortcode) => {
    if (entity === undefined)
      throw new Error("detailPage needs `render` or `entity`");
    // SAFETY: a generated route always names a detail-capable entity.
    return (
      <GenericEntityDetail
        key={shortcode}
        entity={entity as GenericDetailEntity}
        record={data}
      />
    );
  },
  title = (data) =>
    entity === undefined
      ? undefined
      : readRecordField(data, entityRoster[entity].titleField, recordTitle),
}: DetailPageOptions<TQuery>) {
  return function EntityDetailPage() {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const href = useLocation({ select: (location) => location.href });
    // `useParams({ strict: false })` because this component is built before any
    // route object exists to read the literal path from. Every caller is a
    // `$shortcode` route, which is what makes the narrowing safe.
    const shortcode = useParams({
      strict: false,
      select: (params) => params.shortcode,
    });
    if (shortcode === undefined)
      throw new Error("detailPage is installed only on `$shortcode` routes");
    const canonicalShortcode =
      parseShortcode(shortcode)?.shortcode ?? shortcode;
    // SAFETY: the route factory's query options resolve to the page's
    // schema-derived record, while the router library hides that correlation
    // behind conditional generic overloads.
    const detailQuery = useQuery(
      query(shortcode) as UseQueryOptions<DetailRecord<TQuery> | null>,
    );

    const data = detailQuery.data;
    const provisional =
      detailQuery.isPending && data === undefined && entity !== undefined
        ? findCachedListRow(queryClient, entity, canonicalShortcode)
        : undefined;
    const provisionalTitle =
      provisional && entity !== undefined
        ? readRecordField(
            provisional,
            entityRoster[entity].titleField,
            recordTitle,
          )
        : undefined;

    useDetailTitle(
      shortcode,
      (data ? title(data) : provisionalTitle) ?? undefined,
    );

    const resolvedId = data
      ? identifiedRecord.safeParse(data).data?.id
      : undefined;
    useEffect(() => {
      if (resolvedId && resolvedId !== shortcode) {
        void navigate({
          href: href.replace(shortcode, resolvedId),
          replace: true,
        });
      }
    }, [href, navigate, resolvedId, shortcode]);

    if (detailQuery.isError && data === undefined) {
      throw detailQuery.error;
    }

    if (detailQuery.isPending && data === undefined) {
      if (provisional && entity !== undefined) {
        return (
          <ProvisionalEntityDetail
            entity={entity as GenericDetailEntity}
            provisional={provisional}
            shortcode={canonicalShortcode}
          />
        );
      }
      return <DetailPagePending />;
    }

    // The loader covers the initial request. Focus/reconnect refetches or a
    // provisional client navigation can still observe a deleted record, which
    // is a real not-found transition rather than a blank detail page.
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!data) throw notFound();

    return (
      <>
        {render(data, shortcode)}
        <QueryRefreshStatus
          retained="page"
          error={detailQuery.isRefetchError ? detailQuery.error : undefined}
          onRetry={() => {
            void detailQuery.refetch();
          }}
        />
      </>
    );
  };
}

/**
 * The `notFoundComponent` every entity detail route renders. Copy derives
 * from the entity's singular name so generated and hand-written routes read
 * the same.
 */
export function notFoundPage(entity: BrowserRoutedEntity) {
  const { label } = entities[entity];
  const title = `${label} not found`;
  const description = `This ${label.toLocaleLowerCase()} is no longer available.`;
  return function EntityNotFound() {
    return (
      <Page variant="list" title={title} entity={entity}>
        <EmptyState
          size="page"
          description={description}
          action={
            <Button
              variant="outline"
              render={<Link to={entities[entity].routes.list} />}
              nativeButton={false}
            >
              Browse {entities[entity].pluralLabel.toLocaleLowerCase()}
            </Button>
          }
        >
          {title}
        </EmptyState>
      </Page>
    );
  };
}
