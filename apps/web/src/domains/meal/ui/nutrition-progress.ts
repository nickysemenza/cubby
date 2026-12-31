export function nutritionProgress(
  certain: number,
  possible: number,
  target: number,
  budget: boolean,
) {
  const fraction = (value: number) =>
    target > 0 ? Math.min(Math.max(value / target, 0), 1) : 0;
  return {
    solid: fraction(certain),
    faded: fraction(Math.max(certain, possible)),
    over: target > 0 && budget && certain > target,
  };
}
