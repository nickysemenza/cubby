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
    cilantro: "Coriander (cilantro) leaves, raw",
    "brussels sprout": "Brussels sprouts, raw",
    scallion: "Onions, spring or scallions (includes tops and bulb), raw",
    asparagus: "Asparagus, raw",
    beet: "Beets, raw",
    cabbage: "Cabbage, raw",
    "red cabbage": "Cabbage, red, raw",
    "green cabbage": "Cabbage, green, raw",
    "red bell pepper": "Peppers, bell, red, raw",
    "green bell pepper": "Peppers, bell, green, raw",
    radish: "Radishes, raw",
    zucchini: "Squash, summer, zucchini, includes skin, raw",
    pineapple: "Pineapple, raw, all varieties",
    watermelon: "Watermelon, raw",
  }),
);
export function referenceName(name: string, ingredient: string) {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(
        /\b\d+(?:\.\d+)?\s*(?:lbs?|oz|kg|g|ct|each|bunch(?:es)?)\b/gu,
        " ",
      )
      .replace(
        /\b(?:fresh|raw|organic|organics|produce|prepacked|bagged|bag|each|whole|loose)\b/gu,
        " ",
      )
      .replace(/[ ,–-]+/gu, " ")
      .trim()
      .replace(/ies$/u, "y")
      .replace(/potatoes$/u, "potato")
      .replace(/^radishes$/u, "radish")
      .replace(/^(?!asparagus$)(.+)s$/u, "$1")
      .replace(/^green onions?(?: \(scallions?\))?$/u, "scallion");
  const key = clean(ingredient);
  const product = clean(name);
  if (product !== key) return;
  return produce.get(key);
}
