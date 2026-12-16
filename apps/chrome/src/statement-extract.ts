/**
 * On-demand visible statement transaction extractor.
 *
 * Executed ONLY when the member explicitly clicks "Compare visible transactions"
 * in the popup/Side Panel. Extracts structured `{ date, description, amount,
 * pending, isCredit }` rows directly in the page and discards all raw DOM —
 * never runs passively, never captures screenshots, never retains balances or
 * account numbers.
 */
export type ExtractedStatementRow = {
  date: string;
  description: string;
  amount: number;
  pending: boolean;
  isCredit?: boolean;
};

/**
 * Self-contained page function passed to `chrome.scripting.executeScript`.
 * Must not reference any outer-scope bindings.
 */
export function extractVisibleStatementRows(): ExtractedStatementRow[] {
  const MONTHS: Record<string, number> = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12,
  };

  const today = new Date();
  const currentYear = today.getFullYear();

  const pad2 = (n: number) => String(n).padStart(2, "0");

  const validIso = (y: number, m: number, d: number): string | null => {
    if (y < 2000 || y > currentYear + 1 || m < 1 || m > 12 || d < 1 || d > 31) {
      return null;
    }
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() !== m - 1 ||
      probe.getUTCDate() !== d
    ) {
      return null;
    }
    return `${y}-${pad2(m)}-${pad2(d)}`;
  };

  const parseDate = (text: string): { iso: string; raw: string } | null => {
    const isoMatch = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/u);
    if (isoMatch) {
      const iso = validIso(
        Number(isoMatch[1]),
        Number(isoMatch[2]),
        Number(isoMatch[3]),
      );
      if (iso) return { iso, raw: isoMatch[0] };
    }
    const slashMatch = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/u);
    if (slashMatch) {
      let yr = Number(slashMatch[3]);
      if (yr < 100) yr += 2000;
      const iso = validIso(yr, Number(slashMatch[1]), Number(slashMatch[2]));
      if (iso) return { iso, raw: slashMatch[0] };
    }
    const monthFull = text.match(
      /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:,?\s+(20\d{2}))?\b/iu,
    );
    if (monthFull) {
      const month = MONTHS[monthFull[1]!.toLowerCase()];
      const day = Number(monthFull[2]);
      let yr = monthFull[3] ? Number(monthFull[3]) : currentYear;
      if (!monthFull[3] && month) {
        const candidate = new Date(Date.UTC(yr, month - 1, day));
        const maxFuture = today.getTime() + 30 * 86_400_000;
        if (candidate.getTime() > maxFuture) yr -= 1;
      }
      if (month) {
        const iso = validIso(yr, month, day);
        if (iso) return { iso, raw: monthFull[0] };
      }
    }
    return null;
  };

  const parseAmount = (
    text: string,
  ): { amount: number; isCredit?: boolean; raw: string } | null => {
    // Match currency amounts like $42.10, -$42.10, +$42.10, ($42.10), $1,234.56 CR
    const matches = [
      ...text.matchAll(
        /(?<paren>\(\s*\$\s*[\d,]+\.\d{2}\s*\))|(?<sign>[+-])?\s*\$\s*(?<num>[\d,]+\.\d{2})(?:\s*(?<cr>CR))?/giu,
      ),
    ];
    if (matches.length === 0) return null;
    // Prefer the first transaction-amount token (statements with a running
    // balance column put the transaction amount before the trailing balance).
    const first = matches[0]!;
    if (first.groups?.["paren"]) {
      const num = Number(first.groups["paren"].replace(/[^0-9.]/gu, ""));
      if (!Number.isFinite(num) || num <= 0) return null;
      return { amount: -num, raw: first[0] };
    }
    const num = Number((first.groups?.["num"] ?? "").replace(/,/gu, ""));
    if (!Number.isFinite(num) || num === 0) return null;
    const sign = first.groups?.["sign"] ?? "";
    const hasCr = Boolean(first.groups?.["cr"]);
    if (sign === "-") {
      return { amount: -num, raw: first[0] };
    }
    if (sign === "+" || hasCr) {
      return { amount: num, isCredit: true, raw: first[0] };
    }
    return { amount: num, raw: first[0] };
  };

  const IGNORE_ROW_RE =
    /\b(?:beginning balance|ending balance|statement balance|current balance|available credit|minimum payment|total balance|new balance|previous balance|credit limit)\b/iu;

  const isVisible = (el: Element): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const candidates = Array.from(
    document.querySelectorAll(
      'tr, [role="row"], [role="listitem"], li, [data-testid*="transaction" i], [class*="transaction" i]',
    ),
  );

  const matchedEls: HTMLElement[] = [];
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const rawText = (el.innerText || el.textContent || "")
      .replace(/\s+/gu, " ")
      .trim();
    if (rawText.length < 10 || rawText.length > 420) continue;
    if (IGNORE_ROW_RE.test(rawText)) continue;
    const d = parseDate(rawText);
    if (!d) continue;
    const a = parseAmount(rawText);
    if (!a) continue;
    matchedEls.push(el);
  }

  // Keep only the innermost matching row containers so wrapper tables/lists
  // never duplicate their child transaction rows.
  const leafRows = matchedEls.filter(
    (el) => !matchedEls.some((other) => other !== el && el.contains(other)),
  );

  const out: ExtractedStatementRow[] = [];
  for (const el of leafRows) {
    if (out.length >= 150) break;
    const rawText = (el.innerText || el.textContent || "")
      .replace(/\s+/gu, " ")
      .trim();
    const d = parseDate(rawText);
    const a = parseAmount(rawText);
    if (!d || !a) continue;

    const section = el.closest("section, tbody, [role='rowgroup']");
    const sectionHeading =
      section?.querySelector("h1, h2, h3, h4, caption, [role='heading']")
        ?.textContent ?? "";
    const pending =
      /\b(?:pending|processing|authorized)\b/iu.test(rawText) ||
      /\bpending\b/iu.test(sectionHeading);

    const cleanedDesc = rawText
      .replace(d.raw, " ")
      .replace(a.raw, " ")
      // Strip trailing balance currency numbers if present.
      .replace(/[+-]?\s*\$\s*[\d,]+\.\d{2}\s*(?:CR)?/giu, " ")
      .replace(/\b(?:pending|posted|processing|debit|credit)\b/giu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 200);

    if (!cleanedDesc || cleanedDesc.length < 2) continue;

    out.push({
      date: d.iso,
      description: cleanedDesc,
      amount: a.amount,
      pending,
      ...(a.isCredit ? { isCredit: true } : {}),
    });
  }

  return out;
}
