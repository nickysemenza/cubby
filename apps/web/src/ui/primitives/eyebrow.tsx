import { cn } from "cn";
import type { ElementType, ReactNode } from "react";

/**
 * The compact caption label, backed by the `eyebrow` CSS utility (see styles.css).
 * Renders a `<p>` by default; pass `as` for a span/div/th/label. Override
 * tracking/spacing/color via className (cn is twMerge-backed, so a later class
 * wins).
 */
export function Eyebrow({
  children,
  className,
  as: As = "p",
}: {
  children: ReactNode;
  className?: string;
  as?: ElementType;
}) {
  return <As className={cn("eyebrow", className)}>{children}</As>;
}
