// Check the boundaries in the observed page. Either end of a verbatim
// excerpt could have been cut in the middle of a different tracking number.
export function quotesParcelNumber(
  text: string,
  quote: string,
  number: string,
) {
  if (!number || !quote.includes(number)) return false;
  for (
    let start = text.indexOf(quote);
    start >= 0;
    start = text.indexOf(quote, start + 1)
  ) {
    for (
      let offset = quote.indexOf(number);
      offset >= 0;
      offset = quote.indexOf(number, offset + 1)
    ) {
      const left = start + offset;
      const right = left + number.length;
      if (
        !/[\p{L}\p{N}\p{M}_-]$/u.test(
          text.slice(Math.max(0, left - 2), left),
        ) &&
        !/^[\p{L}\p{N}\p{M}_-]/u.test(text.slice(right, right + 2))
      )
        return true;
    }
  }
  return false;
}
