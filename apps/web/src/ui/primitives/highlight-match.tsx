const REGEX_ESCAPE = /[.*+?^${}()|[\]\\]/gu;

/** Split a free-text search query into highlightable tokens of length >= 2. */
export function splitHighlightTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/u)
    .filter((term) => term.length >= 2);
}

/** Highlight query tokens inline without using raw HTML. */
export function HighlightMatch({
  text,
  terms,
}: {
  text: string;
  terms?: readonly string[];
}) {
  const uniqueTerms = [
    ...new Set(
      (terms ?? [])
        .map((term) => term.trim())
        .filter((term) => term.length >= 2),
    ),
  ].sort((left, right) => right.length - left.length);
  if (uniqueTerms.length === 0) return <>{text}</>;
  const pattern = new RegExp(
    `(${uniqueTerms.map((term) => term.replace(REGEX_ESCAPE, "\\$&")).join("|")})`,
    "giu",
  );
  const parts = text.split(pattern);
  if (parts.length <= 1) return <>{text}</>;
  const segments: Array<{ key: string; part: string; match: boolean }> = [];
  let offset = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    segments.push({
      key: `${offset}:${part}`,
      part,
      match: index % 2 === 1,
    });
    offset += part.length;
  }
  return (
    <>
      {segments.map((segment) =>
        segment.match ? (
          <mark
            key={segment.key}
            className="rounded-[2px] bg-primary/15 px-0.5 text-foreground"
          >
            {segment.part}
          </mark>
        ) : (
          segment.part
        ),
      )}
    </>
  );
}
