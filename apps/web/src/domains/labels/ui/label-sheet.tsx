import { getFeatureColor } from "~/entity/presentation/category-theme";
import { getLocationTypeColor } from "~/entity/presentation/location-type-theme";
import { Skeleton } from "~/ui/primitives/skeleton";

import type { LabelItem, SHEET_LAYOUTS, SheetFormat } from "./sheet-layouts";

function getLabelColor(item: LabelItem): string {
  if (item.entityKind === "location" && item.locationType) {
    return getLocationTypeColor(item.locationType);
  }
  if (item.entityKind === "product") {
    return getFeatureColor(item.productFeature);
  }
  return "var(--muted-foreground)";
}

function LabelCell({
  item,
  layout,
  interactive,
  preview,
  onToggle,
}: {
  item: LabelItem & { qrUrl?: string };
  layout: (typeof SHEET_LAYOUTS)[SheetFormat];
  interactive: boolean;
  preview: boolean;
  onToggle?: (shortcode: string) => void;
}) {
  const color = getLabelColor(item);
  const className = [
    "flex break-inside-avoid items-center overflow-hidden text-start",
    interactive &&
      "group relative cursor-pointer transition-opacity duration-(--brand-motion-fast) ease-cozy hover:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
    preview && "rounded-md border border-border/60",
  ]
    .filter(Boolean)
    .join(" ");
  const style = {
    height: layout.labelHeight,
    width: layout.labelWidth,
    gap: layout.contentGap,
    paddingTop: layout.verticalPadding,
    paddingBottom: layout.verticalPadding,
    paddingRight: layout.borderWidth,
    borderLeftWidth: layout.borderWidth,
    borderLeftColor: color,
    borderLeftStyle: "solid" as const,
  };
  const body = (
    <>
      <div className="flex shrink-0 flex-col items-center">
        {item.qrUrl ? (
          <img
            src={item.qrUrl}
            alt={`QR ${item.shortcode}`}
            style={{ height: layout.qrSize, width: layout.qrSize }}
          />
        ) : preview ? (
          <Skeleton
            className="rounded-chip"
            style={{ height: layout.qrSize, width: layout.qrSize }}
          />
        ) : (
          <div style={{ height: layout.qrSize, width: layout.qrSize }} />
        )}
        <div
          className="font-mono tracking-wide"
          style={{ fontSize: layout.shortcodeSize }}
        >
          {/* oxlint-disable-next-line cubby/no-raw-entity-shortcode -- a printed label shows the shortcode as text. */}
          {item.shortcode}
        </div>
      </div>
      <div className="flex min-w-0 flex-col justify-center">
        <div
          className="line-clamp-3 leading-tight font-bold text-foreground"
          style={{ fontSize: layout.nameSize }}
        >
          {item.name}
        </div>
        {preview && item.parentName && (
          <div
            className="truncate text-muted-foreground"
            style={{ fontSize: layout.shortcodeSize }}
          >
            {item.parentName}
          </div>
        )}
      </div>
      {interactive ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 right-1 rounded-chip bg-sheet/95 px-1 text-2xs font-medium text-muted-foreground opacity-0 transition-opacity duration-(--brand-motion-fast) ease-cozy group-hover:opacity-100 group-focus-visible:opacity-100 print:hidden"
        >
          Hide
        </span>
      ) : null}
    </>
  );

  if (interactive && onToggle) {
    return (
      <button
        type="button"
        className={className}
        style={style}
        aria-label={`Hide all copies of ${item.name}`}
        onClick={() => onToggle(item.shortcode)}
      >
        {body}
      </button>
    );
  }

  return (
    <div className={className} style={style}>
      {body}
    </div>
  );
}

export function LabelSheet({
  items,
  layout,
  skip = 0,
  printOnly,
  onToggle,
}: {
  items: (LabelItem & { qrUrl?: string; copyKey?: string })[];
  layout: (typeof SHEET_LAYOUTS)[SheetFormat];
  skip?: number;
  printOnly?: boolean;
  onToggle?: (shortcode: string) => void;
}) {
  const preview = !printOnly;
  const interactive = preview && !!onToggle;
  const n = layout.labelsPerSheet;

  const cells: React.ReactNode[] = [];
  for (let i = 0; i < skip; i++) {
    cells.push(
      // An unused label position on the physical sheet, not a content panel.
      <div
        key={`spacer-${i}`}
        className={
          preview
            ? "rounded-md border border-dashed border-border/40"
            : undefined
        }
        style={{ height: layout.labelHeight, width: layout.labelWidth }}
      />,
    );
  }
  for (const item of items) {
    cells.push(
      <LabelCell
        key={item.copyKey ?? item.shortcode}
        item={item}
        layout={layout}
        interactive={interactive}
        preview={preview}
        onToggle={onToggle}
      />,
    );
  }

  // For on-screen, insert page separators between pages
  let gridChildren: React.ReactNode[] = cells;
  if (!printOnly && cells.length > n) {
    gridChildren = [];
    for (let i = 0; i < cells.length; i++) {
      if (i > 0 && i % n === 0) {
        gridChildren.push(
          <div
            key={`page-sep-${i}`}
            className="col-span-full my-2 border-t border-dashed border-muted-foreground/30"
          />,
        );
      }
      gridChildren.push(cells[i]);
    }
  }

  const sheet = (
    <div
      className={
        printOnly ? "label-sheet hidden gap-0" : "grid gap-0 md:mx-auto"
      }
      style={{
        width: layout.sheetWidth,
        columnGap: layout.columnGap,
        rowGap: 0,
        gridTemplateColumns: `repeat(${layout.cols}, 1fr)`,
      }}
    >
      {gridChildren}
    </div>
  );

  if (printOnly) return sheet;

  return (
    <section
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The fixed-width paper preview must be directly focusable so keyboard users can scroll it horizontally.
      tabIndex={0}
      aria-label="Label sheet preview"
      className="w-full max-w-full min-w-0 overflow-x-auto print:hidden"
    >
      {sheet}
    </section>
  );
}
