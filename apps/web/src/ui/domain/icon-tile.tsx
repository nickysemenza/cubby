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
  "inline-flex shrink-0 items-center justify-center rounded-chip bg-well text-muted-foreground [&>svg]:shrink-0",
  {
    variants: {
      size: {
        // Calibrated to the real tile sizes pages use (h-7 / h-8 / h-10) so a
        // tile sits flush with sibling h-8 image thumbnails. md = 32px (was 36).
        sm: "size-7 [&>svg]:size-3.5",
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
  ref?: React.Ref<HTMLElement>;
}

export const IconTile = ({
  as: Comp = "span",
  size,
  className,
  ref,
  ...props
}: IconTileProps) => (
  <Comp
    className={cn(iconTileVariants({ size }), className)}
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
          : "border-border bg-fill-2 text-foreground-secondary",
        className,
      )}
    >
      {letters}
    </span>
  );
}
