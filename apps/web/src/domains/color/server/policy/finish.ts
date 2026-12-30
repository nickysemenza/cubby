/** Surface finishes by the words that name them, most specific first. */
const SURFACE_FINISHES = [
  ["Semi-gloss", "semi[- ]?gloss"],
  ["Matte", "matte?|flat"],
  ["Satin", "satin|eggshell"],
  ["Gloss", "(?:high[- ])?gloss|glossy"],
  ["Metallic", "metallic|metal"],
  ["Sparkle", "sparkle|sparkly|glitter|galaxy"],
] as const;

const FINISHES = [
  ...SURFACE_FINISHES,
  ["Translucent", "translucent|transparent|clear"],
] as const;
export type ProductFinish = (typeof FINISHES)[number][0];

const whole = (words: string, flags = "iu") =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, flags);
const patterns = FINISHES.map(
  ([finish, words]) => [finish, whole(words)] as const,
);

/** The finish a color name states, e.g. "Matte Black". */
function finishNamed(text: string | null): ProductFinish | null {
  if (!text) return null;
  return patterns.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

const surfaceFinish = whole(
  SURFACE_FINISHES.map(([, words]) => words).join("|"),
  "giu",
);
const everyFinish = whole(FINISHES.map(([, words]) => words).join("|"), "giu");

/** "Matte Black" is black: a finish never changes which color it is. */
export function withoutFinish(name: string): string {
  return name.replace(everyFinish, " ").replace(/\s+/gu, " ").trim();
}

/**
 * Whether a part states only surface finishes (never see-through words like
 * clear, translucent or transparent, which stay as-is for now).
 */
export function isSurfaceFinishOnly(name: string): boolean {
  return (
    /[\p{L}\p{N}]/u.test(name) &&
    !/[\p{L}\p{N}]/u.test(name.replace(surfaceFinish, " "))
  );
}

/** Goods sold by finish, with the finish words that mean something else there. */
const FINISHED_GOODS = [
  {
    goods: whole("filaments?|PLA|PETG|TPU"),
    notInName: null,
    notInColor: null,
  },
  {
    goods: whole(
      [
        "paints?",
        "primers?",
        "lacquers?",
        "varnish(?:es)?",
        "shellac",
        "polycrylic",
        "polyurethane(?! (?:foam|sheet|tub|wheel|hose))",
        "(?:protective|spray|appliance|engine|latex|acrylic) enamel",
        "stains?(?![- ](?:resist|repel|release|remov|guard|proof|fight|free))",
        "(?:wood|deck|concrete) (?:finish(?:es)?|sealers?)",
        "(?:top|clear) ?coats?",
      ].join("|"),
    ),
    notInName: whole("metal", "giu"),
    notInColor: whole("metal", "giu"),
  },
  {
    goods: whole(
      [
        "hardware",
        "(?:door)?knobs?",
        "(?:cabinet|drawer|door) (?:pulls?|handles?|levers?|locks?)",
        "hinges?",
        "faucets?",
        "towel (?:bars?|rings?)",
        "(?:switch|wall|outlet) ?plates?",
      ].join("|"),
    ),
    // Shape and material: a flat washer, a clear knob, a metal hinge.
    notInName: whole("flat|clear|transparent|metal", "giu"),
    notInColor: whole("eggshell|clear|transparent|metal", "giu"),
  },
] as const;

/** Things used with paint, filament or hardware, which have no finish. */
const ACCESSORY = whole(
  "brush(?:es)?|rollers?|trays?|tape|scrapers?|removers?|strippers?|thinner|cleaners?|sprayers?|cloths?|sheets?|box(?:es)?|bins?|containers?|storage|dryers?|holders?|racks?|nozzles?",
);

/** Words that name a shape, a fabric, a shade or a material on other goods. */
const AMBIGUOUS = whole(
  "flat|satin|eggshell|metal|clear|transparent|translucent|sparkle|sparkly|glitter|galaxy",
  "giu",
);

/**
 * The finish a product states. Its color text counts for any product, but only
 * by unmistakable words; its name counts only for goods sold by finish, so
 * ballet flats, flat sheets, clear boxes and satin fabric state none.
 */
export function productFinish(product: {
  readonly name: string;
  readonly color: string | null;
  /** What it is filed under: its category and catalog table. */
  readonly filedUnder: readonly string[];
}): ProductFinish | null {
  const kind = ACCESSORY.test(product.name)
    ? undefined
    : FINISHED_GOODS.find(({ goods }) =>
        [product.name, ...product.filedUnder].some((text) => goods.test(text)),
      );
  const read = (text: string | null, except: RegExp | null) =>
    finishNamed(except && text ? text.replace(except, " ") : text);
  return (
    read(product.color, kind ? kind.notInColor : AMBIGUOUS) ??
    (kind ? read(product.name, kind.notInName) : null)
  );
}
