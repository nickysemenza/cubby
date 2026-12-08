import { useContext } from "react";

import { Picker } from "~/ui/forms/picker";

import {
  setTableDensity,
  TableDensityOverrideContext,
  useRowDensity,
} from "./density";

const DENSITY_OPTIONS = [
  { value: "comfortable", label: "Comfortable" },
  { value: "dense", label: "Compact" },
] as const;

/**
 * The toolbar's one-click density switch: 46px two-line Data-Ink rows or
 * 30px single-line dense rows. Desktop pointers only — touch keeps the
 * comfortable row, so the switch is not drawn there.
 */
export function TableDensityToggle() {
  const override = useContext(TableDensityOverrideContext);
  const { density } = useRowDensity({});
  return (
    <Picker
      mode="segmented"
      label="Row density"
      className="hidden shrink-0 text-2xs md:pointer-fine:flex"
      options={DENSITY_OPTIONS}
      value={density}
      onValueChange={(next) => {
        if (next === "comfortable" || next === "dense") {
          (override?.setDensity ?? setTableDensity)(next);
        }
      }}
    />
  );
}
