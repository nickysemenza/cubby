import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { cn } from "cn";
import {
  Component,
  createElement,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
  useEffect,
  useMemo,
} from "react";

import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import {
  TableDensityOverrideContext,
  type TableDensityOverride,
} from "~/ui/data-ink/table/density";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Section } from "~/ui/surfaces/section";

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

import "./ui-catalog.css";

const RENDERERS: Record<UiSpecimenId, ComponentType> = {
  ...tokenSpecimens,
  ...primitiveSpecimens,
  ...surfaceSpecimens,
  ...dataInkSpecimens,
  ...machinerySpecimens,
  ...domainSpecimens,
  ...formSpecimens,
  ...entityChromeSpecimens,
};

function matches(specimen: UiSpecimenMeta, needle: string) {
  if (!needle) return true;
  return [specimen.title, specimen.id, specimen.note ?? "", ...specimen.files]
    .join(" ")
    .toLocaleLowerCase()
    .includes(needle);
}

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

  useEffect(() => {
    if (!capture) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onSearchChange({ capture: undefined });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [capture, onSearchChange]);

  const visible = UI_SPECIMENS.filter((specimen) => matches(specimen, needle));
  const counts = new Map<string, number>([["all", visible.length]]);
  for (const specimen of visible)
    counts.set(specimen.layer, (counts.get(specimen.layer) ?? 0) + 1);
  const layers = UI_CATALOG_LAYERS.filter(
    (layer) =>
      (view === "all" || view === layer.id) &&
      counts.get(layer.id) !== undefined,
  );
  const showAudit = view === "all" || view === "audit";

  const jumpToSpecimen = (specimenId: string) => {
    const scroll = () => {
      document
        .getElementById(specimenAnchor(specimenId))
        ?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth" });
    };
    if (view === "audit") {
      onSearchChange({ layer: undefined, q: undefined });
      requestAnimationFrame(() => requestAnimationFrame(scroll));
    } else {
      scroll();
    }
  };

  return (
    <SandboxProvider value={sandbox}>
      <div data-ui-catalog className="space-y-4">
        {capture ? null : (
          <SandboxBar search={search} onSearchChange={onSearchChange} />
        )}
        <div
          className={cn(
            "grid min-w-0 gap-6",
            !capture && "lg:grid-cols-[11rem_minmax(0,1fr)]",
          )}
        >
          {capture ? null : (
            <LayerRail
              view={view}
              counts={counts}
              onSelect={(next) =>
                onSearchChange({ layer: next === "all" ? undefined : next })
              }
            />
          )}
          <TableDensityOverrideContext value={densityOverride}>
            <ColorSchemeOverrideProvider value={canvasTheme}>
              <div
                data-testid="ui-catalog-canvas"
                data-theme={canvasTheme ?? undefined}
                data-table-density={dense ? "dense" : undefined}
                data-ui-catalog-motion={reducedMotion ? "reduced" : undefined}
                className="min-w-0 space-y-12 rounded-tray bg-background p-1 text-foreground"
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
                    split={theme === "split"}
                  />
                ))}
                {layers.length === 0 && view !== "audit" ? (
                  <EmptyState size="page" description="Try a shorter search.">
                    No components match “{search.q}”.
                  </EmptyState>
                ) : null}
                {showAudit ? (
                  <CompletenessTable
                    query={needle}
                    onJumpToSpecimen={jumpToSpecimen}
                  />
                ) : null}
              </div>
            </ColorSchemeOverrideProvider>
          </TableDensityOverrideContext>
        </div>
        {capture ? (
          <Button
            size="xs"
            variant="outline"
            className="fixed right-4 bottom-4 z-50 shadow-[var(--shadow-overlay)] print:hidden"
            onClick={() => onSearchChange({ capture: undefined })}
          >
            <XIcon /> Exit capture <Kbd>Esc</Kbd>
          </Button>
        ) : null}
      </div>
    </SandboxProvider>
  );
}

function LayerSection({
  layer,
  label,
  blurb,
  specimens,
  split,
}: {
  layer: UiCatalogLayer;
  label: string;
  blurb: string;
  specimens: readonly UiSpecimenMeta[];
  split: boolean;
}) {
  return (
    <Section
      id={layerAnchor(layer)}
      data-ui-catalog-layer={layer}
      title={label}
      headingAs="h2"
      count={specimens.length}
      caption={blurb}
      className="scroll-mt-20"
    >
      <div className="grid min-w-0 gap-4">
        {specimens.map((specimen) => (
          <SpecimenCard key={specimen.id} specimen={specimen} split={split} />
        ))}
      </div>
    </Section>
  );
}

function SpecimenCard({
  specimen,
  split,
}: {
  specimen: UiSpecimenMeta;
  split: boolean;
}) {
  const stress = useStressMode();
  const render = RENDERERS[specimen.id];
  const body = (
    <SpecimenBoundary key={stress ? "worst" : "normal"} title={specimen.title}>
      {createElement(render)}
    </SpecimenBoundary>
  );
  return (
    <article
      id={specimenAnchor(specimen.id)}
      data-specimen={specimen.id}
      aria-labelledby={`${specimenAnchor(specimen.id)}-title`}
      className="min-w-0 scroll-mt-20 overflow-hidden rounded-sheet border border-border bg-sheet"
    >
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border px-4 py-2.5">
        <h3
          id={`${specimenAnchor(specimen.id)}-title`}
          className="text-sm font-semibold text-foreground-strong"
        >
          {specimen.title}
        </h3>
        {specimen.overlay ? (
          <Badge size="xs" variant="secondary">
            Overlay
          </Badge>
        ) : null}
        {specimen.files.length > 0 ? (
          <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground">
            {specimen.files.map((file) => (
              <li key={file} data-specimen-file={file} className="break-all">
                {file}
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
        <div className="grid min-w-0 md:grid-cols-2">
          {(["light", "dark"] as const).map((pane) => (
            <div
              key={pane}
              data-theme={pane}
              data-ui-catalog-pane={pane}
              className="min-w-0 overflow-x-auto bg-background p-4 text-foreground"
            >
              <ColorSchemeOverrideProvider value={pane}>
                <PaneProvider value={pane}>{body}</PaneProvider>
              </ColorSchemeOverrideProvider>
            </div>
          ))}
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto bg-background p-4">{body}</div>
      )}
    </article>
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

  override componentDidCatch(_error: unknown, _info: ErrorInfo) {}

  override render() {
    if (this.state.error != null)
      return (
        <div data-ui-catalog-error={this.props.title}>
          <ErrorDisplay
            error={this.state.error}
            title={this.props.title}
            onRetry={() => this.setState({ error: null })}
          />
        </div>
      );
    return this.props.children;
  }
}
