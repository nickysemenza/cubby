// Require an exact fresh produce name after removing packaging words.
// Preparations, flavors and varieties must never disappear during matching.
const produce = new Map(
  Object.entries({
    lime: "Limes, raw",
    lemon: "Lemons, raw",
    blackberry: "Blackberries, raw",
    blueberry: "Blueberries, raw",
    raspberry: "Raspberries, raw",
    strawberry: "Strawberries, raw",
    banana: "Bananas, raw",
    avocado: "Avocados, raw, all commercial varieties",
    carrot: "Carrots, raw",
    broccoli: "Broccoli, raw",
    spinach: "Spinach, raw",
    onion: "Onions, raw",
    "yellow onion": "Onions, raw",
    garlic: "Garlic, raw",
    potato: "Potatoes, flesh and skin, raw",
    celery: "Celery, raw",
    cauliflower: "Cauliflower, raw",
  }),
);
export function referenceName(name: string, ingredient: string) {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b\d+(?:\.\d+)?\s*(?:lbs?|oz|kg|g|ct|each)\b/gu, " ")
      .replace(
        /\b(?:fresh|raw|organic|organics|produce|prepacked|bagged|bag|each|whole|loose)\b/gu,
        " ",
      )
      .replace(/[ ,–-]+/gu, " ")
      .trim()
      .replace(/ies$/u, "y")
      .replace(/potatoes$/u, "potato")
      .replace(/s$/u, "");
  const key = clean(ingredient);
  const product = clean(name);
  if (product !== key) return;
  return produce.get(key);
}
