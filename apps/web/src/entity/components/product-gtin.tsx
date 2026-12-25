import { wasm } from "~/lib/wasm";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { useDenseCell } from "~/ui/data-ink/stacked-value";

/** Canonical storage establishes ISBN identity, but not an observed UPC/EAN encoding. */
export function productGtinLabel(gtin: string | null): "ISBN-13" | "GTIN" {
  return gtin !== null && wasm.isbn_from_gtin(gtin) ? "ISBN-13" : "GTIN";
}

export function ProductGtin({ gtin }: { gtin: string }) {
  const dense = useDenseCell();
  const shown = wasm.isbn_from_gtin(gtin)?.isbn13 ?? gtin;
  return dense ? (
    <MiddleTruncate code text={shown} className="font-mono tabular-nums" />
  ) : (
    <span className="font-mono tabular-nums">{shown}</span>
  );
}
