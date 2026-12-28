// Bambu Lab's published PLA Matte palette:
// https://cdn.shopify.com/s/files/1/0584/7236/6216/files/Bambu_PLA_Matte_Hex_Code.pdf?v=1745547424
const bambuMatte: Record<string, string> = {
  "ivory white": "#FFFFFF",
  "bone white": "#CBC6B8",
  "desert tan": "#E8DBB7",
  "latte brown": "#D3B7A7",
  caramel: "#AE835B",
  terracotta: "#B15533",
  "dark brown": "#7D6556",
  "dark chocolate": "#4D3324",
  "lilac purple": "#AE96D4",
  "sakura pink": "#E8AFCF",
  "mandarin orange": "#F99963",
  "lemon yellow": "#F7D959",
  plum: "#950051",
  "scarlet red": "#DE4343",
  "dark red": "#BB3D43",
  "dark green": "#68724D",
  "grass green": "#61C680",
  "apple green": "#C2E189",
  "ice blue": "#A3D8E1",
  "sky blue": "#56B7E6",
  "marine blue": "#0078BF",
  "dark blue": "#042F56",
  "ash gray": "#9B9EA0",
  "nardo gray": "#757575",
  charcoal: "#000000",
};

// Approximate color families, only for complete, unambiguous labels.
const colors: Record<string, string> = {
  black: "#171717",
  white: "#ffffff",
  gray: "#808080",
  grey: "#808080",
  red: "#c93636",
  orange: "#e87524",
  yellow: "#e5c52d",
  green: "#39834c",
  blue: "#326bb1",
  navy: "#243858",
  purple: "#8052a1",
  pink: "#e39ab5",
  brown: "#805c46",
  beige: "#d8c9ad",
  tan: "#c4a47d",
  cream: "#f2e8ce",
  ivory: "#f4eedf",
  charcoal: "#424242",
  silver: "#b8b8b8",
  gold: "#c5a148",
  teal: "#288680",
  olive: "#777b40",
  burgundy: "#792e42",
  maroon: "#762d35",
};

function normalize(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/grey/g, "gray");
}

function colorFor(
  value: string,
  brand?: string | null,
  name?: string,
): string | undefined {
  const label = normalize(value);
  const isBambu = /^(bambu lab|bambulab)$/i.test(brand?.trim() ?? "");
  const isMatte = /\bpla\s+matte\b/i.test(name ?? "");
  if (isBambu && isMatte) {
    const labelWithoutMatte = label.replace(/^matte\s+/, "");
    const byCode: Record<string, string> = {
      "11100": "ivory white",
      "11101": "charcoal",
      "11103": "bone white",
      "11200": "scarlet red",
      "11104": "nardo gray",
      "11500": "grass green",
      "11600": "marine blue",
    };
    const code = labelWithoutMatte.match(/^([a-z ]+?)\s*\((\d{5})\)$/);
    if (code?.[2]) {
      const codeLabel = byCode[code[2]];
      // A conflicting name and code is not evidence for either color.
      return codeLabel && codeLabel === code[1]
        ? bambuMatte[codeLabel]
        : undefined;
    }
    if (byCode[labelWithoutMatte]) return bambuMatte[byCode[labelWithoutMatte]];
    if (bambuMatte[labelWithoutMatte]) return bambuMatte[labelWithoutMatte];
  }
  if (/^#[\da-f]{3}([\da-f]{3})?$/i.test(label)) return label;
  return colors[label];
}

export function ProductColor({
  value,
  brand,
  name,
}: {
  value: string;
  brand?: string | null;
  name?: string;
}) {
  const parts = value.split(/\s+(?:with|and)\s+|\s*\/\s*/i);
  const normalizedParts = parts.map((part, index) =>
    index > 0 ? part.replace(/\s+lid$/i, "") : part,
  );
  const resolved = normalizedParts.map((part) => colorFor(part, brand, name));
  const swatch =
    resolved.length <= 2 && resolved.every(Boolean) ? resolved : [];
  const background =
    swatch.length === 2
      ? `linear-gradient(90deg, ${swatch[0]} 50%, ${swatch[1]} 50%)`
      : swatch[0];

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {background && (
        <span
          aria-hidden="true"
          className="size-3 shrink-0 rounded-full border border-hairline-strong"
          style={{ background }}
        />
      )}
      <span>{value}</span>
    </span>
  );
}
