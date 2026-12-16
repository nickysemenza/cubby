import type { AmountKind } from "@cubby/recipebridge";

import type { Icon } from "~/ui/icon";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { LengthIcon } from "~/ui/icons/length.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { ShapesIcon } from "~/ui/icons/shapes.gen";
import { TemperatureIcon } from "~/ui/icons/temperature.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { VolumeIcon } from "~/ui/icons/volume.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";

const kindIconMap = {
  weight: { Icon: WeightIcon, label: "Weight" },
  volume: { Icon: VolumeIcon, label: "Volume" },
  money: { Icon: MoneyIcon, label: "Money" },
  calories: { Icon: CaloriesIcon, label: "Calories" },
  time: { Icon: TimeIcon, label: "Time" },
  temperature: { Icon: TemperatureIcon, label: "Temperature" },
  length: { Icon: LengthIcon, label: "Length" },
  other: { Icon: ShapesIcon, label: "Other" },
} satisfies Record<AmountKind, { Icon: Icon; label: string }>;

export function kindIconFor(kind: AmountKind) {
  switch (kind) {
    case "weight":
    case "volume":
    case "money":
    case "calories":
    case "time":
    case "temperature":
    case "length":
      return kindIconMap[kind];
    default:
      return kindIconMap.other;
  }
}
