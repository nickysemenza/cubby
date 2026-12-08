import { Picker } from "~/ui/forms/picker";

import { setTableDensity, useRowDensity } from "./density";

const DENSITY_OPTIONS = [
  { value: "comfortable", label: "46px Data-Ink" },
  { value: "dense", label: "30px Dense" },
] as const;

/**
 * The toolbar's one-click density switch: 46px two-line Data-Ink rows or
 * 30px single-line dense rows. Desktop pointers only — touch keeps the
 * comfortable row, so the switch is not drawn there.
 */
export function TableDensityToggle() {
  const { density } = useRowDensity({});
  return (
    <Picker
      mode="segmented"
      label="Row density"
      className="hidden shrink-0 font-mono text-2xs md:pointer-fine:flex"
      options={DENSITY_OPTIONS}
      value={density}
      onValueChange={(next) => {
        if (next === "comfortable" || next === "dense") setTableDensity(next);
      }}
    />
  );
}
