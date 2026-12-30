import type { ProductColorFact } from "@cubby/schemas/color";
import { Link } from "@tanstack/react-router";

import { ColorLabel } from "./color-swatch";

/** A color that opens its family on the Colors chart. */
export function ColorLink({ color }: { color: ProductColorFact }) {
  return (
    <Link
      to="/categories/colors"
      search={{ family: color.families[0] ?? "None" }}
      className="inline-flex min-w-0 rounded-sm align-middle underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11 pointer-coarse:items-center"
    >
      <ColorLabel color={color} />
    </Link>
  );
}
