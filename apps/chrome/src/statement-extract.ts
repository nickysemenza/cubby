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

  const isDigit = (code: number) => code >= 48 && code <= 57;
  const isLetter = (code: number) =>
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  const isAlnum = (code: number) => isDigit(code) || isLetter(code);

  const findNextAmountToken = (
    text: string,
    fromIndex: number,
  ): {
    start: number;
    end: number;
    amount: number;
    isCredit?: boolean;
    raw: string;
  } | null => {
    let idx = text.indexOf("$", fromIndex);
    while (idx !== -1) {
      let start = idx;
      let sign = "";
      let openParen = false;
      let back = idx - 1;
      while (back >= 0 && text[back] === " ") back--;
      if (back >= 0) {
        const ch = text[back]!;
        if (ch === "(") {
          openParen = true;
          start = back;
        } else if (ch === "-" || ch === "+") {
          sign = ch;
          start = back;
        }
      }

      let cur = idx + 1;
      while (cur < text.length && text[cur] === " ") cur++;
      const numStart = cur;
      let sawDigit = false;
      while (cur < text.length) {
        const ch = text[cur]!;
        if (isDigit(text.charCodeAt(cur))) {
          sawDigit = true;
          cur++;
        } else if (ch === "," && sawDigit) {
          cur++;
        } else {
          break;
        }
      }
      if (
        sawDigit &&
        cur + 2 < text.length &&
        text[cur] === "." &&
        isDigit(text.charCodeAt(cur + 1)) &&
        isDigit(text.charCodeAt(cur + 2)) &&
        (cur + 3 === text.length || !isDigit(text.charCodeAt(cur + 3)))
      ) {
        const numText = text.slice(numStart, cur + 3).replaceAll(",", "");
        const num = Number(numText);
        let end = cur + 3;
        if (Number.isFinite(num) && num > 0) {
          if (openParen) {
            let afterParen = end;
            while (afterParen < text.length && text[afterParen] === " ")
              afterParen++;
            if (text[afterParen] === ")") {
              end = afterParen + 1;
              return {
                start,
                end,
                amount: -num,
                raw: text.slice(start, end),
              };
            }
            // Unmatched "(" before "$" — treat as plain unsigned amount.
            start = idx;
          }
          let isCredit = false;
          let afterCr = end;
          while (afterCr < text.length && text[afterCr] === " ") afterCr++;
          if (
            afterCr + 2 <= text.length &&
            text.slice(afterCr, afterCr + 2).toUpperCase() === "CR" &&
            (afterCr + 2 === text.length ||
              !isAlnum(text.charCodeAt(afterCr + 2)))
          ) {
            isCredit = true;
            end = afterCr + 2;
          }
          const raw = text.slice(start, end);
          if (sign === "-") {
            return { start, end, amount: -num, raw };
          }
          if (isCredit) {
            return { start, end, amount: num, isCredit: true, raw };
          }
          // Keep bare "+" positive without forcing `isCredit` so card statements
          // that render charges as "+$12.34" stay governed by sign mode.
          return { start, end, amount: num, raw };
        }
      }
      idx = text.indexOf("$", idx + 1);
    }
    return null;
  };

  const parseAmount = (
    text: string,
  ): { amount: number; isCredit?: boolean; raw: string } | null => {
    const found = findNextAmountToken(text, 0);
    if (!found) return null;
    return {
      amount: found.amount,
      ...(found.isCredit ? { isCredit: true } : {}),
      raw: found.raw,
    };
  };

  const stripAmounts = (text: string): string => {
    let out = "";
    let cursor = 0;
    while (cursor < text.length) {
      const found = findNextAmountToken(text, cursor);
      if (!found) {
        out += text.slice(cursor);
        break;
      }
      out += text.slice(cursor, found.start) + " ";
      cursor = found.end;
    }
    return out;
  };

  const IGNORE_PHRASES = [
    "beginning balance",
    "ending balance",
    "statement balance",
    "current balance",
    "available credit",
    "minimum payment",
    "total balance",
    "new balance",
    "previous balance",
    "credit limit",
  ];

  const hasIgnoredPhrase = (text: string): boolean => {
    const lower = text.toLowerCase();
    return IGNORE_PHRASES.some((phrase) => lower.includes(phrase));
  };

  const STATUS_ONLY_WORDS = new Set([
    "pending",
    "posted",
    "processing",
    "debit",
    "credit",
    "cleared",
  ]);

  const SENSITIVE_LABELS = new Set([
    "acct",
    "account",
    "card",
    "ref",
    "reference",
    "trace",
    "conf",
    "confirmation",
    "routing",
    "ach",
    "wire",
    "check",
  ]);

  const isMaskChar = (ch: string) =>
    ch === "x" || ch === "X" || ch === "*" || ch === "•" || ch === "●";

  const trimPunct = (tok: string): string => {
    let s = 0;
    let e = tok.length;
    const isTrim = (c: string) =>
      c === "(" ||
      c === ")" ||
      c === "[" ||
      c === "]" ||
      c === "," ||
      c === "." ||
      c === ":" ||
      c === ";" ||
      c === "#";
    while (s < e && isTrim(tok[s]!)) s++;
    while (e > s && isTrim(tok[e - 1]!)) e--;
    return tok.slice(s, e);
  };

  const tokenStats = (raw: string) => {
    const core = trimPunct(raw);
    let digits = 0;
    let masks = 0;
    let otherLetters = 0;
    let allowedNumMask = core.length > 0;
    for (let i = 0; i < core.length; i++) {
      const ch = core[i]!;
      const code = core.charCodeAt(i);
      if (isDigit(code)) {
        digits++;
      } else if (isMaskChar(ch)) {
        masks++;
      } else if (ch === "-" || ch === "/") {
        // separator inside numeric/masked code
      } else {
        allowedNumMask = false;
        if (isLetter(code)) otherLetters++;
      }
    }
    const isMasked = masks >= 2 && otherLetters === 0;
    const isNumericOrMasked =
      allowedNumMask && (digits > 0 || isMasked) && otherLetters === 0;
    const isIdCode =
      core.length >= 3 &&
      (digits >= 2 || isMasked) &&
      (digits > 0 || masks > 0);
    return { core, digits, masks, isMasked, isNumericOrMasked, isIdCode };
  };

  const isGroupSeparator = (tok: string): boolean =>
    tok === "-" || tok === "–" || tok === "—" || tok === "/";

  const isLabelConnector = (tok: string): boolean => {
    if (tok === "#" || tok === ":" || isGroupSeparator(tok)) return true;
    const core = trimPunct(tok).toLowerCase();
    return core === "no" || core === "id" || core === "number";
  };

  const advanceNumericRun = (
    tokens: readonly string[],
    startIndex: number,
  ): {
    endIndex: number;
    numericTokens: number;
    totalDigits: number;
    sawMask: boolean;
  } => {
    let j = startIndex;
    let numericTokens = 0;
    let totalDigits = 0;
    let sawMask = false;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      const s = tokenStats(tok);
      if (s.isNumericOrMasked) {
        numericTokens++;
        totalDigits += s.digits;
        if (s.isMasked) sawMask = true;
        j++;
        continue;
      }
      if (
        numericTokens > 0 &&
        isGroupSeparator(tok) &&
        j + 1 < tokens.length &&
        tokenStats(tokens[j + 1]!).isNumericOrMasked
      ) {
        j++;
        continue;
      }
      break;
    }
    return { endIndex: j, numericTokens, totalDigits, sawMask };
  };

  const scrubSensitiveTokens = (input: string): string => {
    const tokens = input
      .split(/\s+/u)
      .map((t) => t.trim())
      .filter(Boolean);
    const kept: string[] = [];
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      const lowerCore = trimPunct(tok).toLowerCase();

      // Scrub "ending in 1234" / "ending in XXXX - 1234".
      if (
        lowerCore === "ending" &&
        i + 2 < tokens.length &&
        trimPunct(tokens[i + 1]!).toLowerCase() === "in" &&
        tokenStats(tokens[i + 2]!).isNumericOrMasked
      ) {
        i = advanceNumericRun(tokens, i + 2).endIndex;
        continue;
      }

      // Scrub explicit labels (account/card/ref/trace/routing/check/etc.) + IDs.
      if (SENSITIVE_LABELS.has(lowerCore)) {
        let j = i + 1;
        while (j < tokens.length && isLabelConnector(tokens[j]!)) {
          j++;
        }
        if (j < tokens.length) {
          const nextStats = tokenStats(tokens[j]!);
          if (nextStats.isIdCode || nextStats.isNumericOrMasked) {
            const firstEnd = j + 1;
            const tailStart =
              firstEnd < tokens.length && isGroupSeparator(tokens[firstEnd]!)
                ? firstEnd + 1
                : firstEnd;
            const run = advanceNumericRun(tokens, tailStart);
            i = run.numericTokens > 0 ? run.endIndex : firstEnd;
            continue;
          }
        }
      }

      const stats = tokenStats(tok);
      // Scrub any single token carrying 4+ digits (card/account/trace) or masked digits.
      if (stats.digits >= 4 || (stats.isMasked && stats.digits >= 1)) {
        i++;
        continue;
      }

      // Scrub grouped digit/mask runs (e.g. "123 456 789", "123 - 456 - 789", "XXXX 12 34").
      if (stats.isNumericOrMasked) {
        const run = advanceNumericRun(tokens, i);
        if (run.numericTokens >= 2 && (run.totalDigits >= 6 || run.sawMask)) {
          i = run.endIndex;
          continue;
        }
      }

      kept.push(tok);
      i++;
    }
    return kept.join(" ").trim();
  };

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
    if (hasIgnoredPhrase(rawText)) continue;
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

  const countAsciiLetters = (text: string): number => {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      if (isLetter(text.charCodeAt(i))) n++;
    }
    return n;
  };

  const stripStatusWords = (text: string): string =>
    text
      .split(/\s+/u)
      .filter((tok) => !STATUS_ONLY_WORDS.has(trimPunct(tok).toLowerCase()))
      .join(" ");

  const extractCellDescription = (
    el: HTMLElement,
    dateRaw: string,
    amountRaw: string,
  ): string => {
    const cells = Array.from(
      el.querySelectorAll(
        ":scope > td, :scope > [role='gridcell'], :scope > [role='cell']",
      ),
    );
    if (cells.length >= 2) {
      let best = "";
      let bestAlpha = 0;
      for (const cell of cells) {
        if (!(cell instanceof HTMLElement) || !isVisible(cell)) continue;
        const text = (cell.innerText || cell.textContent || "")
          .replace(/\s+/gu, " ")
          .trim();
        if (!text || text === dateRaw || text === amountRaw) continue;
        const parsedCellAmount = findNextAmountToken(text, 0);
        if (
          parsedCellAmount &&
          parsedCellAmount.start === 0 &&
          parsedCellAmount.end === text.length
        ) {
          continue;
        }
        if (STATUS_ONLY_WORDS.has(text.toLowerCase())) {
          continue;
        }
        const scrubbed = scrubSensitiveTokens(
          stripAmounts(text.replace(dateRaw, " ").replace(amountRaw, " ")),
        );
        const alphaCount = countAsciiLetters(scrubbed);
        if (alphaCount > bestAlpha) {
          best = scrubbed;
          bestAlpha = alphaCount;
        }
      }
      if (best.length >= 2) return best.slice(0, 160);
    }

    const fallback = scrubSensitiveTokens(
      stripStatusWords(
        stripAmounts(
          (el.innerText || el.textContent || "")
            .replace(/\s+/gu, " ")
            .replace(dateRaw, " ")
            .replace(amountRaw, " "),
        ),
      ),
    );
    return fallback.slice(0, 160);
  };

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

    const cleanedDesc = extractCellDescription(el, d.raw, a.raw);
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
