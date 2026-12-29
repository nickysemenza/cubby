const MEAT_TYPES = new Map(
  [
    "Beef",
    "Bison",
    "Chicken",
    "Duck",
    "Goat",
    "Lamb",
    "Pork",
    "Turkey",
    "Veal",
    "Venison",
  ].map((text) => [text.toLowerCase(), text]),
);

function leanFatRatio(value: string): string {
  const ratio =
    /^(\d{1,3})\s*\/\s*(\d{1,3})$/u.exec(value) ??
    /^(\d{1,3})\s*%\s*lean(?:\s*[/,–—-]?\s*(\d{1,3})\s*%\s*fat)?$/iu.exec(
      value,
    );
  if (!ratio) return value;
  const lean = Number(ratio[1]);
  const fat = ratio[2] === undefined ? 100 - lean : Number(ratio[2]);
  return fat >= 0 && lean + fat === 100 ? `${lean}/${fat}` : value;
}

const canonicalizers = new Map<string, (value: string) => string>([
  ["lean_fat_ratio", leanFatRatio],
  [
    "meat_type",
    (value) =>
      MEAT_TYPES.get(value.toLowerCase().replace(/^ground\s+/u, "")) ?? value,
  ],
]);

export function hasCanonicalCatalogValues(key: string): boolean {
  return canonicalizers.has(key);
}

/** Comparison and grouping label for a catalog cell. Keep the source text for display. */
export function catalogValue(key: string, text: string): string {
  const value = text.trim();
  return canonicalizers.get(key)?.(value) ?? value;
}
