// All serving values here are fictional. Separate stock from package weight and
// keep the label's original serving basis so the demo exercises conversions.
export const groceries = [
  ["Carrots", "Rainbow carrots", 2, 454, 310, 85, 35, 1, 8, 0, 2],
  ["Red lentils", "Split red lentils", 4, 500, 260, 50, 175, 12, 30, 0.5, 6],
  ["Brown rice", "Long grain brown rice", 6, 907, 640, 45, 160, 3, 34, 1, 2],
  ["Lettuce", "Butter lettuce", 3, 170, 90, 85, 15, 1, 2, 0, 1],
  ["Basil", "Fresh sweet basil", 2, 28, 18, 10, 3, 0.3, 0.3, 0.1, 0.2],
  ["Chickpeas", "Chickpeas in water", 2, 425, 425, 130, 150, 8, 24, 2, 6],
  ["Tomatoes", "Vine tomatoes", 4, 680, 420, 125, 25, 1, 5, 0, 2],
] as const;

type Ingredient = (typeof groceries)[number][0] | "Rolled oats";
type Dish = {
  name: string;
  grams: Partial<Record<Ingredient, number>>;
  instruction: string;
};

export const dishes: Dish[] = [
  {
    name: "Breakfast oats",
    grams: { "Rolled oats": 96 },
    instruction:
      "Simmer the oats in water until creamy. Reserve half for tomorrow.",
  },
  {
    name: "Carrot and red lentil soup",
    grams: { Carrots: 250, "Red lentils": 110, Tomatoes: 180 },
    instruction:
      "Dice the carrots and tomatoes. Simmer with the lentils in water until soft, then blend.",
  },
  {
    name: "Garden rice bowls",
    grams: { "Brown rice": 120, Carrots: 120, Basil: 8, Chickpeas: 180 },
    instruction:
      "Cook the rice. Steam the carrots, warm the chickpeas and finish with torn basil.",
  },
  {
    name: "Tomato and basil salad",
    grams: { Tomatoes: 340, Basil: 12, Lettuce: 90 },
    instruction:
      "Slice the tomatoes over the lettuce and tear the basil on top just before serving.",
  },
  {
    name: "Chickpea lettuce wraps",
    grams: { Chickpeas: 240, Lettuce: 140, Carrots: 80 },
    instruction:
      "Mash the chickpeas and fold in grated carrots. Spoon into lettuce cups.",
  },
  {
    name: "Brown rice congee",
    grams: { "Brown rice": 90, Carrots: 110 },
    instruction:
      "Simmer the rice in extra water until it breaks down. Stir in finely grated carrot.",
  },
  {
    name: "Red lentils with tomatoes",
    grams: { "Red lentils": 130, Tomatoes: 280, Basil: 6 },
    instruction:
      "Cook the lentils until tender. Fold in crushed tomatoes and simmer until thick. Finish with basil.",
  },
  {
    name: "Warm chickpea salad",
    grams: { Chickpeas: 230, Tomatoes: 180, Basil: 10 },
    instruction:
      "Warm the chickpeas in a skillet. Toss with chopped tomatoes and basil off the heat.",
  },
  {
    name: "Tomato rice",
    grams: { "Brown rice": 130, Tomatoes: 260 },
    instruction:
      "Grate the tomatoes and cook the rice in their juice with enough water to cover.",
  },
  {
    name: "Carrot ribbon salad",
    grams: { Carrots: 160, Lettuce: 90, Basil: 5 },
    instruction:
      "Peel the carrots into ribbons. Soak briefly in cold water, drain and toss with the greens.",
  },
  {
    name: "Lentil and rice pilaf",
    grams: { "Brown rice": 100, "Red lentils": 60, Carrots: 90 },
    instruction:
      "Start the rice with diced carrots. Stir in rinsed lentils for the final fifteen minutes.",
  },
];

// Recipe zero is the cookbook side dish, followed by the dishes above.
export const menu = [
  ["Lunch on the patio", "lunch", 4],
  ["Soup for the freezer", "dinner", 2],
  ["Packed lunches", "lunch", 5],
  ["Rice bowls after work", "dinner", 3],
  ["Slow morning", "breakfast", 6],
  ["Dinner with Rowan", "dinner", 11],
  ["Lunch between errands", "lunch", 8],
  ["One-pot supper", "dinner", 7],
  ["Market day lunch", "lunch", 10],
  ["Tomato night", "dinner", 9],
  ["Sunday prep", "lunch", 0],
  ["Early breakfast", "breakfast", 6],
  ["Picnic wraps", "lunch", 5],
  ["Soup and a movie", "dinner", 2],
  ["Lunch to go", "lunch", 3],
  ["Garden supper", "dinner", 8],
] as const;

export const gardenCrops = [
  {
    name: "Buttercrunch",
    crop: "lettuce",
    ingredient: "Lettuce",
    quantity: "Six starts",
    harvest: "320 g",
    note: "Pick the outer leaves first.",
    observation: "The outer leaves are large enough for wraps.",
  },
  {
    name: "Genovese",
    crop: "basil",
    ingredient: "Basil",
    quantity: "Three plants",
    harvest: "45 g",
    note: "Pinch the tips regularly for bushier plants.",
    observation: "Pinched the tops above the second set of leaves.",
  },
  {
    name: "Nantes",
    crop: "carrot",
    ingredient: "Carrots",
    quantity: "Two short rows",
    harvest: null,
    note: "Thin seedlings to leave room for the roots.",
    observation: "Thinned the first row and watered deeply.",
  },
] as const;
