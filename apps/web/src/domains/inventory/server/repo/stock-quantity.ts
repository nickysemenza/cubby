/** Add the recorded decimal values and round only once to the stored number. */
export function sumStockQuantities(...values: number[]): number {
  const terms = values.map((value) => {
    const [mantissa = "", exponent = "0"] = String(value).split("e");
    const [whole, fraction = ""] = mantissa.split(".");
    return {
      coefficient: BigInt(`${whole}${fraction}`),
      exponent: Number(exponent) - fraction.length,
    };
  });
  const exponent = terms.reduce((min, term) => Math.min(min, term.exponent), 0);
  const coefficient = terms.reduce(
    (total, term) =>
      total + term.coefficient * 10n ** BigInt(term.exponent - exponent),
    0n,
  );
  return Number(`${coefficient}e${exponent}`);
}
