# Ingredient examples in the dev household

Use a fresh dev instance to explore these records. Existing dev databases keep their original fixtures. The product names and serving values in [the oat fixtures](../../../apps/web/tooling/scenarios/breakfast.ts) come from public labels. The prices, people, receipt and meals are invented.

## Rolled oats

Open **Rolled oats** and expand **Calories**. The 96 g recipe amount provides 360–380 kcal. The two Good & Gather packages have matching formulations, so they contribute once to the mean. **Compare products** still lists all four packages for pricing. Both stocked products share one pantry.

| Before                                              | After                                                                        |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| ![Original single-product oats fixture](before.png) | ![Recipe amount with calorie sources and formulation coverage](overview.png) |

[See the expanded product comparison](comparison.png)

The first market receipt contains two canisters at $5 each and two bags at $7 each. One shopper paid $24. Each shopper has a $12 share.

**Oatmeal for two mornings** and **Leftover oatmeal with granola** share one 440 g cooked batch. Each 220 g portion contributes 180–190 kcal from oats. The second meal adds granola separately.

## Crunchy granola

Only the maple variety has nutrition data. Its label gives a serving weight, so Cubby can scale nutrients for a weighed portion. The package weight is missing, so Cubby cannot derive the price per gram of protein.

[See the one-source estimate on mobile](proxy.png)
