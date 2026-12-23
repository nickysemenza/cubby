import type { Entity } from "@cubby/schemas/entity";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { ClientOnly } from "@tanstack/react-router";
import { cn } from "cn";
import {
  createContext,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

import { useRouteEntity } from "~/entity/hooks/use-route-entity";
import {
  type DetailHeroActions,
  DetailPageHeader,
  type DetailWayfinding,
  ListPageHeader,
  RecordTitleBar,
} from "~/entity/page/entity-page-header";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { type PageLayout, PageWrapper } from "~/ui/surfaces/page-header";

// Lets a list component (which owns the query) report its loaded record
// count up to the enclosing <Page> (which owns the header) without threading
// a prop through every route file. `null` outside a <Page> (or when nothing
// has reported yet) — consumers no-op in that case, see usePageCount.
const PageCountContext = createContext<
  ((count: number | undefined) => void) | null
>(null);

/**
 * Page identity handed DOWN to a page-level table so its toolbar can carry the
 * page's name, count and actions from a stable workbench above it.
 *
 * Provided at render time rather than registered by the table in an effect: a
 * table that claimed the header after paint would make the H1 appear and then
 * vanish on every navigation. `listChrome` is therefore the route's explicit
 * statement, and pages without an operating surface keep their hero.
 */
export interface PageIdentity {
  title: ReactNode;
  eyebrow?: ReactNode;
  entity?: Entity;
  count?: number;
  actions?: ReactNode;
}

const PageIdentityContext = createContext<PageIdentity | null>(null);

const isTextTitle = (value: ReactNode): value is string =>
  typeof value === "string";

/** Stable slots for table-owned query tools, actions, and suggestion status. */
export function usePageWorkbenchTarget(
  slot: "utilities" | "actions" | "status" | "tabs" = "utilities",
  enabled = true,
): HTMLDivElement | null {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  // Portal placement must finish before the inline toolbar can accept edits:
  // moving it later remounts the filter input and discards its pending draft.
  useLayoutEffect(() => {
    setTarget(
      enabled
        ? document.querySelector<HTMLDivElement>(`[data-workbench-${slot}]`)
        : null,
    );
  }, [slot, enabled]);
  return target;
}

/**
 * Read the page's identity from a page-level table's toolbar. `null` on an
 * embedded table, on a page whose route did not opt in, and outside `<Page>` —
 * every consumer must treat that as "render no identity".
 */
export function usePageIdentity(): PageIdentity | null {
  return useContext(PageIdentityContext);
}

/**
 * Detail-only context keeps shared body sections aware of their owner. A
 * workspace page hands its identity down: the record workspace draws it as its
 * title bar instead of a header block above the page.
 */
const PageDetailContext = createContext<
  { entity: Entity; rawData: unknown; identity?: ReactNode } | undefined
>(undefined);

export function usePageDetailContext() {
  return useContext(PageDetailContext);
}

/**
 * Report a list's true filtered record count up to the enclosing `<Page>`
 * header, beside the title as "1,240 expenses" in a workbench. Pass
 * `useEntityList`'s `totalCount`.
 *
 * Effect-based and client-only by design: SSR/first paint renders with no
 * count (avoiding a hydration mismatch), and the count appears a tick after
 * mount once the query resolves. Cleans back up to `undefined` on unmount so
 * switching views (e.g. table vs. gallery) or navigating away never leaves a
 * stale count behind. A no-op outside a `<Page>` (context is `null`) — safe
 * to call from list components that are also embedded standalone elsewhere
 * (e.g. a detail page's nested list).
 */
export function usePageCount(totalCount: number | undefined) {
  const setCount = useContext(PageCountContext);
  useEffect(() => {
    setCount?.(totalCount);
    return () => setCount?.(undefined);
  }, [setCount, totalCount]);
}

interface PageBaseProps {
  title: ReactNode;
  eyebrow?: ReactNode;
  layout?: PageLayout;
  children: ReactNode;
}

/**
 * A bounded page body without a page header. Pending states and print-oriented
 * surfaces still need the same readable-width container, but must not invent
 * an identity header while the route is unavailable.
 */
interface PageBareProps {
  variant: "bare";
  children: ReactNode;
  layout?: PageLayout;
  /** A `PageBand` drawn edge to edge above the bounded body. */
  band?: ReactNode;
  /** Render the page on the paper-canvas backdrop (`bg-page-canvas`). */
  canvas?: boolean;
}

interface PageListProps extends PageBaseProps {
  variant?: "list";
  entity?: Entity;
  actions?: ReactNode;
  /**
   * List pages that are durable operating surfaces use a compact ruled
   * workbench header instead of the editorial page hero. The header remains
   * mounted while the body swaps between table, shelf, board, chart, or other
   * renderers, so page identity and primary actions never jump with the view.
   */
  listChrome?: "hero" | "workbench";
  /** A loader starts optional reads without awaiting them. Their cache may
   * settle between shell render and hydration. Keep the first body stable
   * on these dashboards while the header and navigation render on the server. */
  deferredBody?: boolean;
  /** View/mode control rendered beside the workbench query tier. */
  workbenchControls?: ReactNode;
  /** Compact mode/status control rendered beside the list title. */
  status?: ReactNode;
  /** Today keeps its compact greeting visible; other phone route titles live in the contextual bar. */
  mobileTitleVisible?: boolean;
  /**
   * Standard reading/dashboard gutters inside a full-width page. Ledger and
   * table renderers stay flush so their rules can reach the viewport edge.
   */
  bodyGutter?: "none" | "standard";
  /** Render the page on the paper-canvas backdrop (`bg-page-canvas`). */
  canvas?: boolean;
}

interface PageDetailProps extends PageBaseProps {
  variant: "detail";
  entity: Entity;
  wayfinding?: DetailWayfinding | false;
  /** Beside the title: the kind tag and state. */
  status?: ReactNode;
  /** Under the title band: the declared lines and AI summary. */
  summary?: ReactNode;
  heroNo?: string;
  heroImages?: Array<{ id: string; url: string; filename: string }>;
  heroDisplayImage?: ImageUrlSummary | null;
  /** Edit, the main workflow action, and overflow at every width. */
  heroActions?: DetailHeroActions;
  rawData?: unknown;
  /**
   * The children render the record workspace (`DetailSections`), whose title
   * bar owns the record's identity. Without it the page keeps a header block,
   * for a body that is one form.
   */
  workspace?: boolean;
}

/**
 * Discriminated union — `variant="detail"` requires `entity` at compile time
 * (the spec-plate can't render without it), so callers get a TS error instead of
 * a runtime guard.
 */
type PageProps = PageBareProps | PageListProps | PageDetailProps;

/**
 * The single page shell for bounded bare, list, and detail surfaces. List and
 * detail pages add the shared `PageHeader` and a Suspense boundary;
 * `bare` preserves the same width contract without inventing route identity.
 */
export function Page(props: PageProps) {
  if (props.variant === "bare")
    return (
      <PageCanvas canvas={props.canvas}>
        {props.band}
        <PageWrapper layout={props.layout}>{props.children}</PageWrapper>
      </PageCanvas>
    );
  return props.variant === "detail" ? (
    <DetailPageShell {...props} />
  ) : (
    <ListPageShell {...props} />
  );
}

function ListPageShell(props: PageListProps) {
  const { title, eyebrow, layout, children } = props;
  const autoEntity = useRouteEntity();
  const entity = props.entity ?? autoEntity;
  const [count, setCount] = useState<number | undefined>(undefined);
  const listChrome = props.listChrome ?? "hero";
  const bodyGutter = props.bodyGutter ?? "none";
  const loadingLabel = isTextTitle(title)
    ? `Loading ${title.toLocaleLowerCase()} records…`
    : "Loading records…";
  const actions = props.actions;
  const identity = useMemo<PageIdentity | null>(
    () =>
      listChrome === "workbench"
        ? { title, eyebrow, entity, count, actions }
        : null,
    [listChrome, title, eyebrow, entity, count, actions],
  );
  const page = (
    <div className="scroll-pt-[calc(var(--app-chrome-top)+3rem)]">
      <ListPageHeader
        title={title}
        eyebrow={eyebrow}
        entity={entity}
        actions={actions}
        chrome={listChrome}
        controls={props.workbenchControls}
        status={props.status}
        mobileTitleVisible={props.mobileTitleVisible}
        count={count}
      />
      <PageWrapper
        layout={layout}
        className={layout === "full" ? undefined : "md:pt-0"}
      >
        <PageIdentityContext.Provider value={identity}>
          <ListPageBody
            bodyGutter={bodyGutter}
            workbench={listChrome === "workbench"}
            loadingLabel={loadingLabel}
            setCount={setCount}
          >
            {props.deferredBody ? (
              <ClientOnly
                fallback={<ListLoadingSkeleton label={loadingLabel} />}
              >
                {children}
              </ClientOnly>
            ) : (
              children
            )}
          </ListPageBody>
        </PageIdentityContext.Provider>
      </PageWrapper>
    </div>
  );
  return <PageCanvas canvas={props.canvas}>{page}</PageCanvas>;
}

/** Paper-canvas backdrop under a page when it opts in. */
function PageCanvas({
  canvas = false,
  children,
}: {
  canvas?: boolean;
  children: ReactNode;
}) {
  if (!canvas) return children;
  return (
    <div
      data-page-canvas
      className="min-h-[calc(100dvh-var(--app-chrome-top))] bg-page-canvas pb-6"
    >
      {children}
    </div>
  );
}

function ListPageBody({
  bodyGutter,
  workbench,
  children,
  loadingLabel,
  setCount,
}: {
  bodyGutter: PageListProps["bodyGutter"];
  workbench: boolean;
  children: ReactNode;
  loadingLabel: string;
  setCount: React.Dispatch<React.SetStateAction<number | undefined>>;
}) {
  return (
    <PageDetailContext.Provider value={undefined}>
      <PageCountContext.Provider value={setCount}>
        <Suspense fallback={<ListLoadingSkeleton label={loadingLabel} />}>
          <div
            className={cn(
              workbench ? "space-y-0" : "space-y-3",
              bodyGutter === "standard" && "px-2 md:px-4",
              workbench && bodyGutter === "standard" && "md:pt-2",
            )}
          >
            {children}
          </div>
        </Suspense>
      </PageCountContext.Provider>
    </PageDetailContext.Provider>
  );
}

const ignoreCount = () => undefined;

function DetailPageShell(props: PageDetailProps) {
  const loadingLabel = isTextTitle(props.title)
    ? `Loading ${props.title.toLocaleLowerCase()} details…`
    : "Loading records…";
  const {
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
    workspace,
  } = props;
  const header = useMemo(
    () => ({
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
    }),
    [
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
    ],
  );
  const detail = useMemo(
    () => ({
      entity,
      rawData,
      identity: workspace ? <RecordTitleBar {...header} /> : undefined,
    }),
    [entity, rawData, workspace, header],
  );
  return (
    <PageWrapper layout={props.workspace ? "full" : props.layout}>
      <div
        data-record-page
        className={cn(
          "scroll-pt-[calc(var(--app-chrome-top)+3rem)]",
          !props.workspace && "space-y-3",
        )}
      >
        {props.workspace ? null : <DetailPageHeader {...header} />}
        <PageIdentityContext.Provider value={null}>
          <PageDetailContext.Provider value={detail}>
            <PageCountContext.Provider value={ignoreCount}>
              <Suspense fallback={<ListLoadingSkeleton label={loadingLabel} />}>
                {props.children}
              </Suspense>
            </PageCountContext.Provider>
          </PageDetailContext.Provider>
        </PageIdentityContext.Provider>
      </div>
    </PageWrapper>
  );
}
