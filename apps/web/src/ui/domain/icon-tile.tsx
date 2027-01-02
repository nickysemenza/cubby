import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";

/**
 * Icon-in-a-shape tile — the canonical replacement for the repeated
 * `flex h-N w-N items-center justify-center bg-*` wrapper around a
 * single icon. Muted by default; pass an entity/custom color via `className`
 * (e.g. an entity's `color.bg`/`color.text`) to override. Keep it lean — one
 * axis only (size).
 */
const iconTileVariants = cva(
  "inline-flex shrink-0 items-center justify-center rounded-inner-control bg-well text-muted-foreground [&>svg]:shrink-0",
  {
    variants: {
      size: {
        // Calibrated to the real tile sizes pages use (h-5 / h-7 / h-8 / h-10) so a
        // tile sits flush with sibling nav rows and h-8 image thumbnails.
        xs: "size-5 rounded-chip [&>svg]:size-3",
        sm: "size-7 [&>svg]:size-4",
        md: "size-8 [&>svg]:size-4",
        lg: "size-10 [&>svg]:size-5",
      },
    },
    defaultVariants: { size: "md" },
  },
);

interface IconTileProps
  extends
    React.HTMLAttributes<HTMLElement>,
    VariantProps<typeof iconTileVariants> {
  as?: React.ElementType;
  domain?: SunroomDomainTone;
  /** `solid` uses vivid Rich Orchard fills with high-contrast glyphs (sidebar & headers). */
  variant?: "tinted" | "solid";
  ref?: React.Ref<HTMLElement>;
}

export const IconTile = ({
  as: Comp = "span",
  size,
  domain,
  variant = "tinted",
  className,
  ref,
  ...props
}: IconTileProps) => (
  <Comp
    className={cn(
      iconTileVariants({ size }),
      domain &&
        (variant === "solid"
          ? DOMAIN_SOLID_TILE_CLASS[domain]
          : DOMAIN_TINTED_ICON_CLASS[domain]),
      className,
    )}
    ref={ref}
    {...props}
  />
);

IconTile.displayName = "IconTile";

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

const DOMAIN_TINTED_ICON_CLASS: Record<SunroomDomainTone, string> = {
  plan: "bg-domain-plan-surface text-domain-plan",
  cook: "bg-domain-cook-surface text-domain-cook",
  pantry: "bg-domain-pantry-surface text-domain-pantry",
  garden: "bg-domain-garden-surface text-domain-garden",
  house: "bg-domain-house-surface text-domain-house",
  purchases: "bg-domain-purchases-surface text-domain-purchases",
  finance: "bg-domain-finance-surface text-domain-finance",
};

const DOMAIN_SOLID_TILE_CLASS: Record<SunroomDomainTone, string> = {
  plan: "border-transparent bg-series-3 text-primary-foreground",
  cook: "border-transparent bg-domain-cook text-primary-foreground",
  pantry: "border-transparent bg-domain-pantry text-primary-foreground",
  garden: "border-transparent bg-series-4 text-primary-foreground",
  house: "border-transparent bg-domain-house text-primary-foreground",
  purchases: "border-transparent bg-series-5 text-primary-foreground",
  finance: "border-transparent bg-series-1 text-primary-foreground",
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

/** A record's initials in the app font: flat domain color, or neutral without one. */
export function MonogramTile({
  label,
  domain,
  variant = "tinted",
  size = "sm",
  className,
}: {
  label: string;
  domain?: SunroomDomainTone;
  variant?: "tinted" | "solid";
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const letters = monogramLetters(label);
  return (
    <span
      aria-hidden="true"
      data-slot="monogram-tile"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-well border font-semibold select-none",
        size === "xs" && "size-6 text-2xs",
        size === "sm" && "size-7 text-xs",
        size === "md" && "size-9 text-sm",
        domain
          ? variant === "solid"
            ? DOMAIN_SOLID_TILE_CLASS[domain]
            : DOMAIN_TILE_CLASS[domain]
          : "border-border bg-fill-2 text-foreground-secondary",
        className,
      )}
    >
      {letters}
    </span>
  );
}
