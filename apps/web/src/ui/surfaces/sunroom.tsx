import { cn } from "cn";
import type { ComponentPropsWithoutRef } from "react";

/**
 * Sunroom Hybrid concentric surface primitives:
 * Canvas (page) -> Tray (18px grouped container) -> SunroomSheet (13px white/charcoal card) -> Well (9px inset).
 */

export function Tray({
  className,
  ...props
}: ComponentPropsWithoutRef<"section">) {
  return (
    <section
      data-slot="sunroom-tray"
      className={cn(
        "sunroom-tray flex min-w-0 flex-col gap-2.5 p-3",
        className,
      )}
      {...props}
    />
  );
}

export function TrayHeader({
  className,
  ...props
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="sunroom-tray-header"
      className={cn(
        "flex min-w-0 items-center justify-between gap-2 px-0.5",
        className,
      )}
      {...props}
    />
  );
}

export function TrayTitle({
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<"h2">) {
  return (
    <h2
      data-slot="sunroom-tray-title"
      className={cn(
        "flex min-w-0 items-center gap-2 text-sm font-semibold tracking-[-0.01em] text-foreground-strong",
        className,
      )}
      {...props}
    >
      {children}
    </h2>
  );
}

export function SunroomSheet({
  className,
  ...props
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="sunroom-sheet"
      className={cn("sunroom-sheet min-w-0", className)}
      {...props}
    />
  );
}

export function Well({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="sunroom-well"
      className={cn("sunroom-well min-w-0", className)}
      {...props}
    />
  );
}

export type SunroomDomainTone =
  | "plan"
  | "cook"
  | "pantry"
  | "garden"
  | "house"
  | "purchases"
  | "finance";

const DOMAIN_DOT_CLASS: Record<SunroomDomainTone, string> = {
  plan: "bg-domain-plan",
  cook: "bg-domain-cook",
  pantry: "bg-domain-pantry",
  garden: "bg-domain-garden",
  house: "bg-domain-house",
  purchases: "bg-domain-purchases",
  finance: "bg-domain-finance",
};

const DOMAIN_TILE_CLASS: Record<SunroomDomainTone, string> = {
  plan: "bg-domain-plan-surface text-domain-plan border-domain-plan/20",
  cook: "bg-domain-cook-surface text-domain-cook border-domain-cook/20",
  pantry: "bg-domain-pantry-surface text-domain-pantry border-domain-pantry/20",
  garden: "bg-domain-garden-surface text-domain-garden border-domain-garden/20",
  house: "bg-domain-house-surface text-domain-house border-domain-house/20",
  purchases:
    "bg-domain-purchases-surface text-domain-purchases border-domain-purchases/20",
  finance:
    "bg-domain-finance-surface text-domain-finance border-domain-finance/20",
};

export function DomainDot({
  domain,
  className,
}: {
  domain: SunroomDomainTone;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        DOMAIN_DOT_CLASS[domain],
        className,
      )}
    />
  );
}

/** First letter or digit of up to two words: ".COM Domain" → "CD", "Job #3" → "J3". */
function monogramLetters(label: string): string {
  const letters = label
    .trim()
    .split(/[\s-]+/u)
    .map((part) => part.match(/[\p{L}\p{N}]/u)?.[0] ?? "")
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return letters || "·";
}

export function MonogramTile({
  label,
  domain,
  size = "sm",
  className,
}: {
  label: string;
  domain?: SunroomDomainTone;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const letters = monogramLetters(label);
  return (
    <span
      aria-hidden="true"
      data-slot="monogram-tile"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-well border font-mono font-semibold tracking-[-0.02em] select-none",
        size === "xs" && "size-6 text-2xs",
        size === "sm" && "size-7 text-xs",
        size === "md" && "size-9 text-sm",
        domain
          ? DOMAIN_TILE_CLASS[domain]
          : "border-border bg-well text-foreground-secondary",
        className,
      )}
    >
      {letters}
    </span>
  );
}
