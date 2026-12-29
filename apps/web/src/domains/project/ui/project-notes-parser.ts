/**
 * A light convention inside a Project's freeform `notes`: a blockquote that
 * opens with `Decision:` records a decision, optionally labelled and priced.
 *
 *   > Decision (Framing · Oct 3): Switched to cedar posts, +$1,340.
 *
 * The label is whatever sits in `( )` or `[ ]` between `Decision` and the
 * colon; the cost delta is the first signed dollar amount in the text. Every
 * other blockquote stays ordinary prose.
 */
interface ProjectDecision {
  id: string;
  text: string;
  label: string | null;
  /** Signed dollars (`+$1,340` → 1340, `-$200` → -200); null when unpriced. */
  costDelta: number | null;
}

export interface ParsedProjectNotes {
  /** The notes with decision blockquotes removed, otherwise untouched. */
  body: string;
  decisions: ProjectDecision[];
}

const QUOTE_LINE = /^ {0,3}>/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const DECISION_HEAD =
  /^(?:\*\*|__)?decision(?:\s*[([]([^)\]]*)[)\]])?\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i;
const COST_DELTA = /(?:^|[\s(])([+\-−–])\s?\$\s?(\d[\d,]*(?:\.\d{1,2})?)/;

function stripQuote(line: string): string {
  return line.replace(/^ {0,3}> ?/, "");
}

function parseDecision(lines: readonly string[], index: number) {
  const joined = lines.map(stripQuote).join(" ").replace(/\s+/g, " ").trim();
  const head = DECISION_HEAD.exec(joined);
  if (!head) return null;
  const text = joined.slice(head[0].length).trim();
  const cost = COST_DELTA.exec(text);
  const magnitude = cost?.[2] ? Number(cost[2].replaceAll(",", "")) : null;
  const label = head[1]?.trim() || null;
  return {
    id: `decision-${index}`,
    text,
    label,
    costDelta:
      magnitude == null || !Number.isFinite(magnitude)
        ? null
        : cost?.[1] === "+"
          ? magnitude
          : -magnitude,
  } satisfies ProjectDecision;
}

/** Split decision blockquotes out of a Project's markdown notes. */
export function parseProjectNotes(markdown: string): ParsedProjectNotes {
  const lines = markdown.split(/(?<=\n)/);
  const kept: string[] = [];
  const decisions: ProjectDecision[] = [];
  let fence: string | undefined;
  let removed = false;
  const lineText = (line: string) => line.replace(/\r?\n$/, "");
  const blank = (line: string | undefined) =>
    line !== undefined && /^\s*$/.test(line);

  for (let at = 0; at < lines.length;) {
    const line = lines[at]!;
    const marker = FENCE.exec(lineText(line));
    if (fence || marker) {
      if (fence) {
        if (
          marker?.[1] &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length &&
          !marker[2]?.trim()
        )
          fence = undefined;
      } else if (marker?.[1]?.[0] === "~" || !marker?.[2]?.includes("`")) {
        fence = marker?.[1];
      }
      kept.push(line);
      at += 1;
      removed = false;
      continue;
    }

    if (!QUOTE_LINE.test(line)) {
      if (!(
        removed &&
        blank(line) &&
        (kept.length === 0 || blank(kept.at(-1)))
      )) {
        kept.push(line);
      }
      if (!blank(line)) removed = false;
      at += 1;
      continue;
    }

    const quote: string[] = [];
    while (at < lines.length && QUOTE_LINE.test(lines[at]!)) {
      quote.push(lines[at]!);
      at += 1;
    }
    const decision = parseDecision(quote.map(lineText), decisions.length);
    if (decision) {
      decisions.push(decision);
      removed = true;
    } else {
      kept.push(...quote);
      removed = false;
    }
  }
  // Blank separators saved just before a removed final quote are outside the body.
  if (removed) {
    while (blank(kept.at(-1))) kept.pop();
  }
  return { body: kept.join(""), decisions };
}
