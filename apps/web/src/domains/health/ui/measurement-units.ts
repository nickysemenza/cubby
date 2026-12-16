import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";

/** HealthKit reports percentages as fractions; body mass displays in pounds. */
export function displayValue(value: number, unit: string | null) {
  if (unit === "%") return value * 100;
  if (unit === "kg") return kgToLb(value);
  return value;
}
export function displayUnit(type: string, unit: string | null) {
  if (!unit || unit === "count") return "";
  if (unit === "kg") return BODY_WEIGHT_UNIT;
  if (unit === "count/min" && type.includes("HeartRate")) return "bpm";
  if (unit === "count/min" && type.endsWith("RespiratoryRate"))
    return "breaths/min";
  return unit;
}
