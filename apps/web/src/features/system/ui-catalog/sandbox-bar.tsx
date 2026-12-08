import { ArrowsOutIcon } from "@phosphor-icons/react/dist/csr/ArrowsOut";
import { PauseIcon } from "@phosphor-icons/react/dist/csr/Pause";

import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { Toggle } from "~/ui/primitives/toggle";

import { UI_CATALOG_LAYERS } from "./catalog";
import type { UiCatalogSearch, UiCatalogView } from "./search";

type Patch = (patch: Partial<UiCatalogSearch>) => void;

const THEMES = [
  { value: "app", label: "App" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Warm Dark" },
  { value: "split", label: "Side-by-side" },
] as const;

const DENSITIES = [
  { value: "comfortable", label: "46px" },
  { value: "dense", label: "30px" },
] as const;

const DATA = [
  { value: "normal", label: "Normal" },
  { value: "stress", label: "Worst-case" },
] as const;

/** Sticky sandbox controls; every value lives in the URL. */
export function SandboxBar({
  search,
  onSearchChange,
}: {
  search: UiCatalogSearch;
  onSearchChange: Patch;
}) {
  return (
    <div
      data-ui-catalog-bar
      className="sticky top-0 z-30 -mx-1 flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-background/95 px-1 py-2 backdrop-blur-sm"
    >
      <SearchField
        label="Search components"
        placeholder="Search components and files"
        value={search.q ?? ""}
        onChange={(value) => onSearchChange({ q: value || undefined })}
        className="w-full sm:w-64"
      />
      <Picker
        mode="segmented"
        label="Theme"
        options={THEMES}
        value={search.theme ?? "app"}
        onValueChange={(value) => {
          const theme = THEMES.find((option) => option.value === value)?.value;
          onSearchChange({ theme: theme === "app" ? undefined : theme });
        }}
      />
      <Picker
        mode="segmented"
        label="Density"
        options={DENSITIES}
        value={search.density ?? "comfortable"}
        onValueChange={(value) =>
          onSearchChange({ density: value === "dense" ? "dense" : undefined })
        }
      />
      <Picker
        mode="segmented"
        label="Data"
        options={DATA}
        value={search.stress ? "stress" : "normal"}
        onValueChange={(value) =>
          onSearchChange({ stress: value === "stress" ? true : undefined })
        }
      />
      <Toggle
        variant="outline"
        size="sm"
        pressed={search.motion === "reduced"}
        onPressedChange={(pressed) =>
          onSearchChange({ motion: pressed ? "reduced" : undefined })
        }
      >
        <PauseIcon /> Reduce motion
      </Toggle>
      <Button
        variant="outline"
        size="sm"
        onClick={() => onSearchChange({ capture: true })}
      >
        <ArrowsOutIcon /> Capture
      </Button>
    </div>
  );
}

/** Jumps between layers; `All` keeps every layer on one long page. */
export function LayerRail({
  view,
  counts,
  onSelect,
}: {
  view: UiCatalogView;
  counts: ReadonlyMap<string, number>;
  onSelect: (view: UiCatalogView) => void;
}) {
  const items: readonly { id: UiCatalogView; label: string }[] = [
    { id: "all", label: "All" },
    ...UI_CATALOG_LAYERS,
    { id: "audit", label: "Completeness" },
  ];
  return (
    <nav
      aria-label="Design system layers"
      className="flex flex-wrap gap-1 lg:sticky lg:top-16 lg:flex-col lg:self-start"
    >
      {items.map((item) => {
        const count = counts.get(item.id);
        return (
          <Button
            key={item.id}
            size="sm"
            variant={view === item.id ? "secondary" : "ghost"}
            aria-current={view === item.id ? "true" : undefined}
            className="justify-between gap-3 lg:w-full"
            onClick={() => onSelect(item.id)}
          >
            {item.label}
            {count !== undefined ? (
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(count)}
              </span>
            ) : null}
          </Button>
        );
      })}
    </nav>
  );
}
