import { cn } from "cn";
import type { ComponentType, ReactNode } from "react";

import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

import type { UiCatalogLayer, UiSpecimenId } from "./catalog";

/** One renderer per catalogued specimen of a layer, enforced by the type. */
export type SpecimenRenderers<Layer extends UiCatalogLayer> = Record<
  UiSpecimenId<Layer>,
  ComponentType
>;

/** A labelled cluster of variants inside a specimen. */
export function Demo({
  label,
  children,
  className,
  stack = false,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  /** Lay the variants out in a column instead of a wrapping row. */
  stack?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-2xs font-medium tracking-[0.02em] text-muted-foreground">
        {label}
      </p>
      <div
        className={cn(
          "min-w-0",
          stack ? "flex flex-col gap-2" : "flex flex-wrap items-center gap-2",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * The overlay's chrome drawn in place: the same Sheet surface, hairline,
 * radius and floating elevation the portalled layer uses, so the card shows
 * what opens without covering the page. The live trigger sits beside it.
 */
export function StaticOverlay({
  surface = "sheet",
  title,
  description,
  footer,
  children,
  className,
}: {
  surface?: "sheet" | "tray" | "menu";
  title?: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      aria-hidden
      data-static-overlay
      className={cn(
        popoverElevationClassName,
        "pointer-events-none grid w-full max-w-sm gap-3 border border-border bg-sheet text-sm text-foreground select-none",
        surface === "tray" && "rounded-tray p-5",
        surface === "sheet" && "rounded-sheet p-5",
        surface === "menu" && "max-w-56 gap-0.5 rounded-sheet p-1",
        className,
      )}
    >
      {title ? (
        <div className="flex flex-col gap-1">
          <p className="font-heading text-lg/6 font-[650] tracking-[-0.02em] text-foreground-strong">
            {title}
          </p>
          {description ? (
            <p className="text-sm text-muted-foreground">{description}</p>
          ) : null}
        </div>
      ) : null}
      {children}
      {footer ? (
        <div className="flex flex-wrap justify-end gap-2">{footer}</div>
      ) : null}
    </div>
  );
}

/** A static menu row matching `menu-item-base`. */
export function StaticMenuItem({
  children,
  active = false,
  destructive = false,
}: {
  children: ReactNode;
  active?: boolean;
  destructive?: boolean;
}) {
  return (
    <div
      className={cn(
        "menu-item-base px-2",
        active && "bg-accent text-accent-foreground",
        destructive && "text-destructive",
      )}
    >
      {children}
    </div>
  );
}

/** Static preview on the left, live trigger on the right. */
export function OverlayDemo({
  preview,
  trigger,
}: {
  preview: ReactNode;
  trigger: ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-start">
      <Demo label="Static chrome" stack>
        {preview}
      </Demo>
      <Demo label="Live">{trigger}</Demo>
    </div>
  );
}
