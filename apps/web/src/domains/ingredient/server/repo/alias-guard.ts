/**
 * Guardrails for ingredient canonicalization, AI merge linking, and alias
 * appending. Prevents merging physically incompatible forms (e.g. fine sea
 * salt vs Diamond Crystal kosher salt, or solid cocktail ice vs tap water) and
 * rejects quantity/modifier-polluted alias strings.
 */

type SaltCrystalClass =
  | "diamond_crystal"
  | "morton_kosher"
  | "fine_or_table"
  | "flaky"
  | "coarse_sea";

const hasWord = (text: string, word: string): boolean =>
  new RegExp(`\\b${word}\\b`, "iu").test(text);

export function detectSaltCrystalClass(text: string): SaltCrystalClass | null {
  return classifySalt(text.trim().toLowerCase());
}

function classifySalt(lower: string): SaltCrystalClass | null {
  if (!hasWord(lower, "salt")) return null;
  if (lower.includes("diamond crystal")) return "diamond_crystal";
  if (hasWord(lower, "morton") && hasWord(lower, "kosher")) {
    return "morton_kosher";
  }
  if (
    hasWord(lower, "flaky") ||
    hasWord(lower, "flaked") ||
    hasWord(lower, "maldon")
  ) {
    return "flaky";
  }
  if (
    hasWord(lower, "fine") ||
    hasWord(lower, "table") ||
    hasWord(lower, "iodized")
  ) {
    return "fine_or_table";
  }
  if (hasWord(lower, "coarse")) return "coarse_sea";
  return null;
}

const solidIceNames = new Set([
  "ice",
  "ice cube",
  "ice cubes",
  "crushed ice",
  "shaved ice",
  "cocktail ice",
  "cubed ice",
]);

const liquidWaterNames = new Set([
  "water",
  "tap water",
  "cold water",
  "warm water",
  "hot water",
  "boiling water",
  "filtered water",
  "spring water",
  "distilled water",
]);

/**
 * True when two ingredient names represent incompatible physical forms or
 * volume-to-weight density classes that must never auto-merge or alias onto
 * one another (e.g. `"fine sea salt"` vs `"Diamond Crystal kosher salt"`, or
 * `"ice cubes"` vs `"water"`).
 */
export function areIncompatibleIngredientForms(
  queryName: string,
  candidateName: string,
): boolean {
  const query = queryName.trim().toLowerCase();
  const candidate = candidateName.trim().toLowerCase();
  const qSalt = classifySalt(query);
  const cSalt = classifySalt(candidate);
  if (qSalt !== null && cSalt !== null && qSalt !== cSalt) {
    return true;
  }
  if (
    (solidIceNames.has(query) && liquidWaterNames.has(candidate)) ||
    (liquidWaterNames.has(query) && solidIceNames.has(candidate))
  ) {
    return true;
  }
  return false;
}

const POLLUTED_ALIAS_PATTERNS: readonly RegExp[] = [
  /^plus\b/iu,
  /\bplus\s+more\b/iu,
  /\bplus\s+extra\b/iu,
  /^\d/u,
  /^[¼½¾⅓⅔⅛⅜⅝⅞]/u,
  /^(?:several|some|few|tightly|loosely)\s+/iu,
];

const MAX_SAFE_ALIAS_LENGTH = 60;

/**
 * Rejects alias strings that carry leading quantities, `"plus ..."` clauses,
 * or stray modifier phrases (e.g. `"plus 2½ teaspoons kosher salt"`,
 * `"cilantro leaves and stems plus more"`), or conflict with the target
 * ingredient's crystal/form class.
 */
export function isSafeIngredientAlias(
  alias: string,
  targetIngredientName?: string,
): boolean {
  const trimmed = alias.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SAFE_ALIAS_LENGTH) {
    return false;
  }
  if (POLLUTED_ALIAS_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  if (
    targetIngredientName &&
    areIncompatibleIngredientForms(trimmed, targetIngredientName)
  ) {
    return false;
  }
  return true;
}
