/** HealthKit reports percentages as fractions, including saturation and body fat. */
export function displayValue(value: number, unit: string | null) {
  return unit === "%" ? value * 100 : value;
}
export function displayUnit(type: string, unit: string | null) {
  if (!unit || unit === "count") return "";
  if (unit === "count/min" && type.includes("HeartRate")) return "bpm";
  if (unit === "count/min" && type.endsWith("RespiratoryRate"))
    return "breaths/min";
  return unit;
}
