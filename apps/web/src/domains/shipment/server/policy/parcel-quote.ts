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
      if (wholeNumber(text, left, right)) return true;
    }
  }
  return false;
}

function wholeNumber(text: string, left: number, right: number) {
  return (
    !/[\p{L}\p{N}\p{M}_-]$/u.test(text.slice(Math.max(0, left - 2), left)) &&
    !/^[\p{L}\p{N}\p{M}_-]/u.test(text.slice(right, right + 2))
  );
}

// Carriers group long numbers with spaces. Keep the original offsets so
// removing those spaces cannot erase the surrounding word boundaries.
export function printedParcelNumbers(markdown: string) {
  const text = markdown.toUpperCase();
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i]!.trim()) offsets.push(i);
  const compact = text.replaceAll(/\s/gu, "");
  return (value: string) => {
    const number = value.toUpperCase().replaceAll(/\s/gu, "");
    if (!number) return false;
    for (
      let start = compact.indexOf(number);
      start >= 0;
      start = compact.indexOf(number, start + 1)
    ) {
      const left = offsets[start]!;
      const right = offsets[start + number.length - 1]! + 1;
      if (!wholeNumber(text, left, right)) continue;
      // A group cannot consume part of a slash-delimited value or cross rows.
      if (
        right - left > number.length &&
        (text[left - 1] === "/" ||
          text[right] === "/" ||
          text.slice(left, right).includes("\n"))
      )
        continue;
      return true;
    }
    return false;
  };
}
