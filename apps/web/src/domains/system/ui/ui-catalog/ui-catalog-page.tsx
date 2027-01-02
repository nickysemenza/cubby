import { cn } from "cn";
import {
  Component,
  createElement,
  type ComponentType,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import {
  TableDensityOverrideContext,
  type TableDensityOverride,
} from "~/ui/data-ink/table/density";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Section } from "~/ui/surfaces/section";

import { KitchenSinkExamples } from "../pages/kitchen-sink";
import {
  layerAnchor,
  specimenAnchor,
  UI_CATALOG_LAYERS,
  UI_SPECIMENS,
  type UiCatalogLayer,
  type UiSpecimenId,
  type UiSpecimenMeta,
} from "./catalog";
import { CompletenessTable } from "./completeness-table";
import { dataInkSpecimens } from "./layer-data-ink";
import { domainSpecimens } from "./layer-domain";
import { domainWidgetSpecimens } from "./layer-domain-widgets";
import { entityChromeSpecimens } from "./layer-entity-chrome";
import { formSpecimens } from "./layer-forms";
import { machinerySpecimens } from "./layer-machinery";
import { primitiveSpecimens } from "./layer-primitives";
import { surfaceSpecimens } from "./layer-surfaces";
import { tokenSpecimens } from "./layer-tokens";
import { LayerRail, SandboxBar } from "./sandbox-bar";
import {
  PaneProvider,
  SandboxProvider,
  sandboxFor,
  useStressMode,
  type UiTheme,
} from "./sandbox-context";
import type { UiCatalogSearch, UiCatalogView } from "./search";
import { TokenTweaker } from "./token-tweaker";
import {
  countTokenTweaks,
  EMPTY_TOKEN_TWEAKS,
  loadStoredTokenTweaks,
  renderTokenOverridesCss,
  saveStoredTokenTweaks,
  type TokenTweaks,
} from "./token-tweaker-state";

import "./ui-catalog.css";

const RENDERERS: Record<UiSpecimenId, ComponentType> = {
  workflows: KitchenSinkExamples,
  ...tokenSpecimens,
  ...primitiveSpecimens,
  ...surfaceSpecimens,
  ...dataInkSpecimens,
  ...machinerySpecimens,
  ...domainSpecimens,
  ...formSpecimens,
  ...entityChromeSpecimens,
  ...domainWidgetSpecimens,
};

function matches(specimen: UiSpecimenMeta, needle: string) {
  if (!needle) return true;
  return [
    specimen.title,
    specimen.id,
    specimen.note ?? "",
    ...specimen.files,
    ...(specimen.sourceFiles ?? []),
  ]
    .join(" ")
    .toLocaleLowerCase()
    .includes(needle);
}

type SpecimenWidth = NonNullable<UiCatalogSearch["width"]>;

/**
 * The `/system/ui` kitchen sink. `All` draws every layer and specimen in one
 * un-virtualized scroll so ⌘F and full-page screenshots reach everything.
 */
export function UiCatalogPage({
  search,
  onSearchChange,
}: {
  search: UiCatalogSearch;
  onSearchChange: (patch: Partial<UiCatalogSearch>) => void;
}) {
  const view: UiCatalogView = search.layer ?? "all";
  const theme: UiTheme = search.theme ?? "app";
  const dense = search.density === "dense";
  const stress = search.stress === true;
  const reducedMotion = search.motion === "reduced";
  const capture = search.capture === true;
  const needle = (search.q ?? "").trim().toLocaleLowerCase();

  const sandbox = useMemo(() => sandboxFor(stress), [stress]);
  const densityOverride = useMemo<TableDensityOverride>(
    () => ({
      density: dense ? "dense" : "comfortable",
      setDensity: (next) =>
        onSearchChange({ density: next === "dense" ? "dense" : undefined }),
    }),
    [dense, onSearchChange],
  );
  const canvasTheme = theme === "light" || theme === "dark" ? theme : null;
  const rootRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [tweakerOpen, setTweakerOpen] = useState(false);
  const [tweaks, setTweaks] = useState<TokenTweaks>(EMPTY_TOKEN_TWEAKS);
  const hydratedTweaks = useRef(false);

  useEffect(() => {
    const stored = loadStoredTokenTweaks();
    hydratedTweaks.current = true;
    if (countTokenTweaks(stored) > 0) setTweaks(stored);
  }, []);

  useEffect(() => {
    if (!hydratedTweaks.current) return;
    saveStoredTokenTweaks(tweaks);
  }, [tweaks]);

  const tweakCount = useMemo(() => countTokenTweaks(tweaks), [tweaks]);
  const overrideCss = useMemo(() => renderTokenOverridesCss(tweaks), [tweaks]);

  // The sticky bar's real height drives the rail's offset and every jump
  // target's scroll margin, so neither slides under the bar when it wraps.
  useEffect(() => {
    const root = rootRef.current;
    const bar = barRef.current;
    if (!root) return;
    if (!bar) {
      root.style.setProperty("--sandbox-bar-height", "0px");
      return;
    }
    const measure = () =>
      root.style.setProperty(
        "--sandbox-bar-height",
        `${Math.ceil(bar.getBoundingClientRect().height)}px`,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [capture]);

  // Portalled overlays (dialogs, popovers, sheets, tooltips) render outside
  // the catalog, so Reduce motion is set on the document root.
  useEffect(() => {
    if (!reducedMotion) return;
    const html = document.documentElement;
    html.setAttribute("data-ui-catalog-motion", "reduced");
    return () => html.removeAttribute("data-ui-catalog-motion");
  }, [reducedMotion]);

  useEffect(() => {
    if (!capture) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onSearchChange({ capture: undefined });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [capture, onSearchChange]);

  const visible = useMemo(
    () => UI_SPECIMENS.filter((specimen) => matches(specimen, needle)),
    [needle],
  );
  const counts = useMemo(() => {
    const map = new Map<string, number>([["all", visible.length]]);
    for (const specimen of visible)
      map.set(specimen.layer, (map.get(specimen.layer) ?? 0) + 1);
    return map;
  }, [visible]);
  const layers = useMemo(
    () =>
      UI_CATALOG_LAYERS.filter(
        (layer) =>
          (view === "all" || view === layer.id) &&
          counts.get(layer.id) !== undefined,
      ),
    [view, counts],
  );
  const showAudit = view === "all" || view === "audit";

  const pendingJump = useRef<string | null>(null);
  useEffect(() => {
    if (view !== "all" || !pendingJump.current) return;
    document.getElementById(pendingJump.current)?.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
    });
    pendingJump.current = null;
  }, [view, reducedMotion]);

  const jumpToSpecimen = useCallback(
    (specimenId: string) => {
      const anchor = specimenAnchor(specimenId);
      if (view === "audit") {
        pendingJump.current = anchor;
        onSearchChange({ layer: undefined, q: undefined });
      } else {
        document.getElementById(anchor)?.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
        });
      }
    },
    [view, onSearchChange, reducedMotion],
  );

  return (
    <SandboxProvider value={sandbox}>
      {overrideCss ? (
        <style data-ui-catalog-token-overrides>{overrideCss}</style>
      ) : null}
      <div ref={rootRef} data-ui-catalog className="space-y-4">
        {capture ? null : (
          <SandboxBar
            search={search}
            onSearchChange={onSearchChange}
            barRef={barRef}
            tweakerOpen={tweakerOpen}
            tweakCount={tweakCount}
            onToggleTweaker={() => setTweakerOpen((open) => !open)}
          />
        )}
        <div
          className={cn(
            "grid min-w-0 gap-6",
            !capture &&
              (tweakerOpen
                ? "lg:grid-cols-[11rem_minmax(0,1fr)] xl:grid-cols-[11rem_minmax(0,1fr)_20rem]"
                : "lg:grid-cols-[11rem_minmax(0,1fr)]"),
          )}
        >
          {capture ? null : (
            <LayerRail
              view={view}
              search={search}
              counts={counts}
              onSelect={(next) =>
                onSearchChange({ layer: next === "all" ? undefined : next })
              }
            />
          )}
          <CatalogCanvas
            canvasTheme={canvasTheme}
            dense={dense}
            densityOverride={densityOverride}
            layers={layers}
            visible={visible}
            split={theme === "split"}
            width={search.width ?? "full"}
            showAudit={showAudit}
            needle={needle}
            onJumpToSpecimen={jumpToSpecimen}
          />
          {!capture && tweakerOpen ? (
            <TokenTweaker
              tweaks={tweaks}
              onChange={setTweaks}
              onClose={() => setTweakerOpen(false)}
            />
          ) : null}
        </div>
        {capture ? (
          <Button
            size="xs"
            variant="outline"
            className="fixed right-4 bottom-4 z-50 shadow-overlay print:hidden"
            onClick={() => onSearchChange({ capture: undefined })}
          >
            <CloseIcon /> Exit capture <Kbd>Esc</Kbd>
          </Button>
        ) : null}
      </div>
    </SandboxProvider>
  );
}

/**
 * Memoized so live CSS-variable tweaks in `TokenTweaker` update styles at 60fps
 * without re-rendering every specimen subtree.
 */
const CatalogCanvas = memo(function CatalogCanvas({
  canvasTheme,
  dense,
  densityOverride,
  layers,
  visible,
  split,
  width,
  showAudit,
  needle,
  onJumpToSpecimen,
}: {
  canvasTheme: "light" | "dark" | null;
  dense: boolean;
  densityOverride: TableDensityOverride;
  layers: readonly (typeof UI_CATALOG_LAYERS)[number][];
  visible: readonly UiSpecimenMeta[];
  split: boolean;
  width: SpecimenWidth;
  showAudit: boolean;
  needle: string;
  onJumpToSpecimen: (specimenId: string) => void;
}) {
  return (
    <TableDensityOverrideContext value={densityOverride}>
      <ColorSchemeOverrideProvider value={canvasTheme}>
        <div
          data-testid="ui-catalog-canvas"
          data-theme={canvasTheme ?? undefined}
          data-table-density={dense ? "dense" : undefined}
          className={cn(
            "min-w-0 space-y-7 bg-background text-foreground",
            canvasTheme && "rounded-sheet border border-border p-3",
          )}
        >
          {layers.map((layer) => (
            <LayerSection
              key={layer.id}
              layer={layer.id}
              label={layer.label}
              blurb={layer.blurb}
              specimens={visible.filter(
                (specimen) => specimen.layer === layer.id,
              )}
              split={split}
              width={width}
            />
          ))}
          {layers.length === 0 && !showAudit ? (
            <EmptyState size="page" description="Try a shorter search.">
              No components match “{needle}”.
            </EmptyState>
          ) : null}
          {showAudit ? (
            <CompletenessTable
              query={needle}
              onJumpToSpecimen={onJumpToSpecimen}
            />
          ) : null}
        </div>
      </ColorSchemeOverrideProvider>
    </TableDensityOverrideContext>
  );
});

function LayerSection({
  layer,
  label,
  blurb,
  specimens,
  split,
  width,
}: {
  layer: UiCatalogLayer;
  label: string;
  blurb: string;
  specimens: readonly UiSpecimenMeta[];
  split: boolean;
  width: SpecimenWidth;
}) {
  return (
    <Section
      id={layerAnchor(layer)}
      data-ui-catalog-layer={layer}
      title={label}
      headingAs="h2"
      count={specimens.length}
      caption={blurb}
    >
      <div
        className={cn(
          "grid min-w-0 gap-3.5",
          !split && width === "full" && "md:grid-cols-2",
        )}
      >
        {specimens.map((specimen) => (
          <SpecimenCard
            key={specimen.id}
            specimen={specimen}
            split={split}
            width={width}
          />
        ))}
      </div>
    </Section>
  );
}

function SpecimenCard({
  specimen,
  split,
  width,
}: {
  specimen: UiSpecimenMeta;
  split: boolean;
  width: SpecimenWidth;
}) {
  const stress = useStressMode();
  const render = RENDERERS[specimen.id];
  const body = (
    <SpecimenBoundary key={stress ? "worst" : "normal"} title={specimen.title}>
      <Suspense
        fallback={
          <div
            data-ui-catalog-suspending={specimen.id}
            className="flex min-h-12 items-center"
          >
            <LoadingLine />
          </div>
        }
      >
        {createElement(render)}
      </Suspense>
    </SpecimenBoundary>
  );
  const titleId = `${specimenAnchor(specimen.id)}-title`;
  const allFiles = [...specimen.files, ...(specimen.sourceFiles ?? [])];
  return (
    <article
      id={specimenAnchor(specimen.id)}
      data-specimen={specimen.id}
      aria-labelledby={titleId}
      className={cn(
        "min-w-0 rounded-sheet bg-sheet p-4 shadow-sheet",
        !split && width === "full" && !specimen.compact && "md:col-span-2",
      )}
    >
      <header className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h3
          id={titleId}
          className="text-sm font-semibold tracking-[-0.01em] text-foreground-strong"
        >
          {specimen.title}
        </h3>
        {specimen.overlay ? (
          <Badge size="xs" variant="secondary">
            Overlay
          </Badge>
        ) : null}
        {allFiles.length > 0 ? (
          <ul
            aria-label="Source files"
            className="flex min-w-0 flex-wrap gap-1.5 font-mono text-2xs text-muted-foreground sm:ml-auto"
          >
            {allFiles.map((file) => (
              <li
                key={file}
                data-specimen-file={file}
                title={file}
                className="min-w-0 rounded-chip bg-fill-1 px-1.5 py-0.5 [overflow-wrap:anywhere]"
              >
                {file.replace(/^(ui|entity|domains)\//, "")}
              </li>
            ))}
          </ul>
        ) : null}
        {specimen.note ? (
          <p className="basis-full text-xs text-muted-foreground">
            {specimen.note}
          </p>
        ) : null}
      </header>
      {split ? (
        <div className="@container mt-3 min-w-0">
          <div className="grid min-w-0 gap-3 @min-[48rem]:grid-cols-2">
            {(["light", "dark"] as const).map((pane) => (
              <div
                key={pane}
                data-theme={pane}
                data-ui-catalog-pane={pane}
                className="min-w-0 overflow-x-auto rounded-sheet bg-background p-4 text-foreground shadow-sheet"
              >
                <p className="mb-3 text-2xs font-medium text-muted-foreground">
                  {pane === "light" ? "Light" : "Dark"}
                </p>
                <ColorSchemeOverrideProvider value={pane}>
                  <PaneProvider value={pane}>
                    <SpecimenFrame width={width}>{body}</SpecimenFrame>
                  </PaneProvider>
                </ColorSchemeOverrideProvider>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div
          className={cn("mt-3 min-w-0", width === "full" && "overflow-x-auto")}
        >
          <SpecimenFrame width={width}>{body}</SpecimenFrame>
        </div>
      )}
    </article>
  );
}

function SpecimenFrame({
  width,
  children,
}: {
  width: SpecimenWidth;
  children: ReactNode;
}) {
  const narrow = width !== "full";
  return (
    <div
      className={cn(
        narrow && "@container mx-auto min-w-0 outline outline-border",
        width === "inspector" && "max-w-[400px]",
        width === "phone" && "max-w-[340px]",
      )}
    >
      {narrow ? (
        <p className="border-b border-border px-2 py-1 text-2xs text-muted-foreground">
          {width === "inspector" ? "400px · Inspector" : "340px · Phone"}
        </p>
      ) : null}
      <div className={narrow ? "min-w-0 overflow-x-auto" : undefined}>
        {children}
      </div>
    </div>
  );
}

/** One failing specimen draws its error instead of taking the page down. */
class SpecimenBoundary extends Component<
  { title: string; children: ReactNode },
  { error: unknown }
> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    if (this.state.error != null)
      return (
        <div data-ui-catalog-error={this.props.title}>
          <InlineLoadFailure
            error={this.state.error}
            title={this.props.title}
            onRetry={() => this.setState({ error: null })}
          />
        </div>
      );
    return this.props.children;
  }
}
