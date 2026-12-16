# Ingredient examples in the dev household

Use a fresh dev instance to explore these records. Existing dev databases keep their original fixtures. The oat brands and serving values in [the oat fixtures](../../../apps/web/tooling/scenarios/breakfast.ts) come from public labels. The prices, people, receipt and meals are invented.

## Rolled oats

Open **Rolled oats** and select **Calories** in the Nutrition Facts card on Overview. The 96 g recipe amount provides 360–380 kcal. Open Calories to see both formulations at the low end. Expand a formulation to see its packages. The two Good & Gather packages have matching formulations, so they contribute once to the mean. **Compare products** still lists all four packages for pricing. Both stocked products share one pantry.

| Before                                              | After                                                                        |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| ![Original single-product oats fixture](before.png) | ![Recipe amount with calorie sources and formulation coverage](overview.png) |

[See both calorie sources at the low end](sources.png) · [Compare all packages](comparison.png)

The first market receipt contains two canisters at $5 each and two bags at $7 each. One shopper paid $24. Each shopper has a $12 share.

**Oatmeal for two mornings** and **Leftover oatmeal with granola** share one 440 g cooked batch. Each 220 g portion contributes 180–190 kcal from oats. The second meal adds granola separately.

## Crunchy granola

Only the maple variety has nutrition data. Its label gives a serving weight, so Cubby can scale nutrients for a weighed portion. The package weight is missing, so Cubby cannot derive the price per gram of protein.

[See the one-source estimate on mobile](proxy.png)

## Around the house

- **Plant the kitchen garden** has a $120–$160 budget. Sowing lettuce and carrots uses $25 of that budget. The $40 drip line is extra, bringing the total to $160–$200.
- In **Raised beds**, follow Buttercrunch lettuce from the seed packet through a planting and harvest. The Nantes carrots show a failed crop and a plan to try again.
- In **Wardrobe**, open the cotton field shirt to trace its inventory photo back to the product.
- In **Workshop**, look for the drill and its battery inspection task. Open a Corner Hardware receipt to compare the purchased supplies with the tools on hand.

The other grocery labels are fictional examples for testing portions and conversions.
