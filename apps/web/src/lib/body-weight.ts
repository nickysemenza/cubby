/**
 * Body weight is stored and exchanged in kilograms but always displayed in
 * pounds (household preference). Cooking and ingredient masses stay metric.
 */
export const BODY_WEIGHT_UNIT = "lb";

const LB_PER_KG = 2.2046226218;

export function kgToLb(kg: number): number {
  return kg * LB_PER_KG;
}

export function lbToKg(lb: number): number {
  return lb / LB_PER_KG;
}
