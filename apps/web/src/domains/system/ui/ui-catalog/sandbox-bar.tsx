import { cn } from "cn";
import {
  type MouseEvent,
  type ReactNode,
  type Ref,
  useId,
  useState,
} from "react";

import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { MaximizeIcon } from "~/ui/icons/maximize.gen";
import { OptionsIcon } from "~/ui/icons/options.gen";
import { PauseIcon } from "~/ui/icons/pause.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import { UI_CATALOG_LAYERS } from "./catalog";
import type { UiCatalogSearch, UiCatalogView } from "./search";

type Patch = (patch: Partial<UiCatalogSearch>) => void;

const THEMES = [
  { value: "app", label: "App" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "split", label: "Side-by-side" },
] as const;

const DENSITIES = [
  { value: "comfortable", label: "34px" },
  { value: "dense", label: "28px" },
] as const;

const WIDTHS = [
  { value: "full", label: "Full" },
  { value: "inspector", label: "Inspector" },
  { value: "phone", label: "Phone" },
] as const;

const DATA = [
  { value: "normal", label: "Normal" },
  { value: "stress", label: "Worst-case" },
] as const;

/** A visible caption beside a segmented control; the group keeps its own name. */
function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <span aria-hidden className="text-2xs font-medium text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

/**
 * Sticky sandbox controls; every value lives in the URL. Desktop keeps one
 * row; phones keep search and fold the rest behind `Controls`.
 */
export function SandboxBar({
  search,
  onSearchChange,
  barRef,
  tweakerOpen = false,
  tweakCount = 0,
  onToggleTweaker,
}: {
  search: UiCatalogSearch;
  onSearchChange: Patch;
  barRef?: Ref<HTMLDivElement>;
  tweakerOpen?: boolean;
  tweakCount?: number;
  onToggleTweaker?: () => void;
}) {
  const controlsId = useId();
  const [open, setOpen] = useState(false);
  const reduced = search.motion === "reduced";
  return (
    <div
      ref={barRef}
      data-testid="ui-catalog-bar"
      className="sticky top-[var(--app-chrome-top,0px)] z-20 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-background/95 py-2 backdrop-blur-sm"
    >
      <div className="flex min-w-0 flex-1 basis-44 items-center gap-2 md:max-w-56 md:flex-none lg:max-w-64">
        <SearchField
          label="Search components"
          placeholder="Search components and files"
          value={search.q ?? ""}
          onChange={(value) => onSearchChange({ q: value || undefined })}
          className="min-w-0 flex-1"
        />
        <Button
          variant="outline"
          size="sm"
          className="md:hidden"
          aria-expanded={open}
          aria-controls={controlsId}
          onClick={() => setOpen((value) => !value)}
        >
          <OptionsIcon /> Controls
        </Button>
      </div>
      <div
        id={controlsId}
        className={cn(
          "min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-2 md:flex md:basis-auto",
          open ? "flex" : "hidden",
        )}
      >
        <Labelled label="Theme">
          <Picker
            mode="segmented"
            label="Theme"
            options={THEMES}
            value={search.theme ?? "app"}
            onValueChange={(value) => {
              const theme = THEMES.find(
                (option) => option.value === value,
              )?.value;
              onSearchChange({ theme: theme === "app" ? undefined : theme });
            }}
          />
        </Labelled>
        <Labelled label="Density">
          <Picker
            mode="segmented"
            label="Density"
            options={DENSITIES}
            value={search.density ?? "comfortable"}
            onValueChange={(value) =>
              onSearchChange({
                density: value === "dense" ? "dense" : undefined,
              })
            }
          />
        </Labelled>
        <Labelled label="Width">
          <Picker
            mode="segmented"
            label="Width"
            options={WIDTHS}
            value={search.width ?? "full"}
            onValueChange={(value) =>
              onSearchChange({
                width:
                  value === "inspector" || value === "phone"
                    ? value
                    : undefined,
              })
            }
          />
        </Labelled>
        <Labelled label="Data">
          <Picker
            mode="segmented"
            label="Data"
            options={DATA}
            value={search.stress ? "stress" : "normal"}
            onValueChange={(value) =>
              onSearchChange({ stress: value === "stress" ? true : undefined })
            }
          />
        </Labelled>
        <div className="flex items-center gap-1.5">
          <LazyTooltip content="Reduce motion">
            <Button
              variant="outline"
              size="sm"
              aria-pressed={reduced}
              className="aria-pressed:bg-well"
              onClick={() =>
                onSearchChange({ motion: reduced ? undefined : "reduced" })
              }
            >
              <PauseIcon />
              <span className="md:max-2xl:sr-only">Reduce motion</span>
            </Button>
          </LazyTooltip>
          {onToggleTweaker ? (
            <Button
              variant="outline"
              size="sm"
              aria-pressed={tweakerOpen}
              className="aria-pressed:bg-well"
              title="Live token tweaker"
              onClick={onToggleTweaker}
            >
              <AppearanceIcon />
              <span>Tokens</span>
              {tweakCount > 0 ? (
                <Badge
                  variant="signal"
                  size="xs"
                  className="font-mono tabular-nums"
                >
                  {formatCount(tweakCount)}
                </Badge>
              ) : null}
            </Button>
          ) : null}
          <LazyTooltip content="Capture: hide the controls for screenshots">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSearchChange({ capture: true })}
            >
              <MaximizeIcon />
              <span className="md:max-2xl:sr-only">Capture</span>
            </Button>
          </LazyTooltip>
        </div>
      </div>
    </div>
  );
}

type RailItem = { id: UiCatalogView; label: string };

const RAIL_ITEMS: readonly RailItem[] = [
  { id: "all", label: "All" },
  ...UI_CATALOG_LAYERS,
  { id: "audit", label: "Completeness" },
];

/** The catalog URL for one view, keeping every other sandbox value. */
function viewHref(search: UiCatalogSearch, view: UiCatalogView) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({
    ...search,
    layer: view === "all" ? undefined : view,
  })) {
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "?";
}

/** Links between layers; `All` keeps every layer on one long page. */
export function LayerRail({
  view,
  search,
  counts,
  onSelect,
}: {
  view: UiCatalogView;
  search: UiCatalogSearch;
  counts: ReadonlyMap<string, number>;
  onSelect: (view: UiCatalogView) => void;
}) {
  return (
    <nav
      aria-label="Design system layers"
      className="lg:sticky lg:top-[calc(var(--app-chrome-top,0px)+var(--sandbox-bar-height,48px)+12px)] lg:self-start"
    >
      <ul className="flex flex-wrap gap-1 lg:flex-col">
        {RAIL_ITEMS.map((item) => {
          const count = counts.get(item.id);
          const current = view === item.id;
          return (
            <li key={item.id}>
              <a
                href={viewHref(search, item.id)}
                aria-current={current ? "location" : undefined}
                onClick={(event: MouseEvent<HTMLAnchorElement>) => {
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.button !== 0
                  )
                    return;
                  event.preventDefault();
                  onSelect(item.id);
                }}
                className={cn(
                  "flex h-7 items-center justify-between gap-3 rounded-control px-2.5 text-sm text-foreground-secondary outline-none hover:bg-menu-focus hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 lg:w-full",
                  current && "bg-menu-focus font-medium text-foreground-strong",
                )}
              >
                {item.label}
                {count !== undefined ? (
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCount(count)}
                  </span>
                ) : null}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
