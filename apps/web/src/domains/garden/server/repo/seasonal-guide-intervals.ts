const pad2 = (value: number) => String(value).padStart(2, "0");

export function seasonalGuideIntervals(
  months: readonly number[] | null,
  window: { from?: string; to?: string },
  currentYear: number,
) {
  if (!months?.length) return [];
  const firstYear = window.from ? Number(window.from.slice(0, 4)) : undefined;
  const lastYear = window.to ? Number(window.to.slice(0, 4)) : undefined;
  const fromYear = firstYear ?? Math.min(currentYear, lastYear ?? currentYear);
  const toYear = lastYear ?? Math.max(currentYear, firstYear ?? currentYear);
  const runs: Array<{ first: number; last: number }> = [];
  for (const month of [...new Set(months)].sort((a, b) => a - b)) {
    const previous = runs.at(-1);
    if (previous && previous.last + 1 === month) previous.last = month;
    else runs.push({ first: month, last: month });
  }

  const intervals: Array<{ start: string; end: string; confident: false }> = [];
  for (let year = fromYear; year <= toYear; year++) {
    const yearString = String(year).padStart(4, "0");
    for (const { first, last } of runs) {
      const start = `${yearString}-${pad2(first)}-01`;
      const monthEnd = new Date(`${yearString}-${pad2(last)}-01T00:00:00Z`);
      monthEnd.setUTCMonth(last, 0);
      const end = `${yearString}-${pad2(last)}-${pad2(monthEnd.getUTCDate())}`;
      if (
        (window.from && end < window.from) ||
        (window.to && start > window.to)
      )
        continue;
      intervals.push({ start, end, confident: false });
    }
  }
  return intervals;
}
