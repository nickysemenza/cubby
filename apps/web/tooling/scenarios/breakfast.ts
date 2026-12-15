// Public Nutrition Facts per stated serving. Store only the fields used by the
// demo. Prices, stock, receipts and meals are fictional. No network at seed time.
const storeBrand = {
  brand: "Good & Gather",
  servingGrams: 40,
  nutrients: { kcal: 150, protein: 5, carbs: 27, fat: 2.5, fiber: 4 },
  formulation: {
    variant: "Good & Gather Old Fashioned Oats",
    ingredients: "Whole grain rolled oats",
    evidence:
      "Same ingredients and matching per-serving labels for both sizes.",
  },
};

export const oatPackages = [
  {
    brand: "Quaker",
    name: "Old Fashioned Oats, 42 oz canister",
    price: 5,
    ounces: 42,
    servingGrams: 40,
    nutrients: { kcal: 150, protein: 5, carbs: 27, fat: 3, fiber: 4 },
    source: "https://www.target.com/p/-/A-13331320",
  },
  {
    brand: "Bob's Red Mill",
    name: "Gluten Free Organic Old Fashioned Rolled Oats, 32 oz",
    price: 7,
    ounces: 32,
    servingGrams: 48,
    nutrients: { kcal: 190, protein: 6, carbs: 33, fat: 3, fiber: 5 },
    source: "https://www.target.com/p/-/A-85793926",
  },
  {
    ...storeBrand,
    name: "Old Fashioned Oats, 18 oz",
    ounces: 18,
    price: 3,
    source: "https://www.target.com/p/-/A-79364883",
  },
  {
    ...storeBrand,
    name: "Old Fashioned Oats, 42 oz",
    ounces: 42,
    price: 4,
    source: "https://www.target.com/p/-/A-79364999",
  },
] as const;

// Two of each stocked package. Derive the receipt and its allocations from the same lines.
export const restock = oatPackages.slice(0, 2).map((item) => ({
  title: `${item.brand} ${item.name}`,
  price: item.price,
  quantity: 2,
  cost: item.price * 2,
}));
