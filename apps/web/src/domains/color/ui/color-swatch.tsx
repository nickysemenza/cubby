import type { ProductColorFact } from "@cubby/schemas/color";
import { cn } from "cn";

/**
 * The shades of one color, already resolved by the server. Decorative: the
 * color's name always sits beside it. `many` colors draw nothing.
 */
export function ColorSwatch({
  color,
  size = "md",
  className,
}: {
  color: Pick<ProductColorFact, "pattern" | "hexes">;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  if (color.pattern === "many") return null;
  const [first, second] = color.hexes;
  return (
    <span
      aria-hidden="true"
      className={cn(
        // Dark needs the stronger edge, or a near-black shade melts into the page.
        "inline-block shrink-0 border border-[light-dark(var(--hairline-strong),var(--input-border))]",
        size === "sm" && "size-3 rounded-full",
        size === "md" && "size-5.5 rounded-[5px]",
        size === "lg" && "size-10 rounded-md",
        !first && "border-dashed border-input-border",
        className,
      )}
      style={{
        background:
          first && second
            ? `linear-gradient(90deg, ${first} 50%, ${second} 50%)`
            : first,
      }}
    />
  );
}

/** Swatch and the color's own name, as tables and records show it. */
export function ColorLabel({
  color,
  size,
}: {
  color: Pick<ProductColorFact, "pattern" | "hexes" | "name" | "families">;
  size?: "sm" | "md";
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2 align-middle">
      <ColorSwatch color={color} size={size} />
      <span className="min-w-0">{color.name ?? color.families.join(", ")}</span>
    </span>
  );
}
