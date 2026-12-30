/** Surface finishes by the words that name them, most specific first. */
const FINISHES = [
  ["Semi-gloss", "semi[- ]?gloss"],
  ["Matte", "matte?|flat"],
  ["Satin", "satin|eggshell"],
  ["Gloss", "(?:high[- ])?gloss|glossy"],
  ["Metallic", "metallic|metal"],
  ["Sparkle", "sparkle|sparkly|glitter|galaxy"],
  ["Translucent", "translucent|transparent|clear"],
] as const;
export type ProductFinish = (typeof FINISHES)[number][0];

const whole = (words: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, "iu");
const patterns = FINISHES.map(
  ([finish, words]) => [finish, whole(words)] as const,
);

/** The finish a color name states, e.g. "Matte Black". */
export function finishNamed(text: string | null): ProductFinish | null {
  if (!text) return null;
  return patterns.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

/** "Matte Black" is black: a finish never changes which color it is. */
export function withoutFinish(name: string): string {
  return patterns
    .reduce((text, [, pattern]) => text.replace(pattern, " "), name)
    .replace(/\s+/gu, " ")
    .trim();
}
