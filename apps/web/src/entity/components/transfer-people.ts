/**
 * The people a transfer's "From → To" title names, once each: moving money
 * between one person's own accounts names one.
 */
export const transferPeople = (title: string): string[] => {
  const ends = title.split(" → ").map((name) => name.trim());
  return ends.length === 2 && ends.every(Boolean) ? [...new Set(ends)] : [];
};
