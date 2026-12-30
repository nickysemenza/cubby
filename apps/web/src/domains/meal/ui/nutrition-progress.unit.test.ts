import vectors from "@cubby/schemas/golden-vectors/nutrition-progress.json";
import { expect, it } from "vite-plus/test";

import { nutritionProgress } from "./nutrition-progress";

it.each(vectors.cases)(
  "$label",
  ({ certain, possible, target, budget, solid, faded, over }) => {
    expect(nutritionProgress(certain, possible, target, budget)).toEqual({
      solid,
      faded,
      over,
    });
  },
);
