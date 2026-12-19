// Some plain alternatives copy entire stylesheets from the HTML part.
// Require whole lines and an exact style element, allowing mail wrapping.
export function receiptText(text: string, html: string | null) {
  if (!html || !text.includes("{") || !text.includes("}")) return text;
  const compact = text.replace(/\s/g, "");
  const positions: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text.charAt(i))) positions.push(i);
  }

  let kept = "";
  let from = 0;
  let cursor = 0;
  // Bound searches on fragmented messages. Ignore any unterminated tail.
  const parts = html.split(/<\/style\s*>/i, 65);
  parts.pop();
  for (const part of parts) {
    const css = /<style(?:\s[^<>]*)?>([^<]*)$/i
      .exec(part)?.[1]
      ?.replace(/\s/g, "");
    if (!css?.includes("{") || !css.includes(":") || !css.endsWith("}"))
      continue;
    const index = compact.indexOf(css, cursor);
    if (index < 0) continue;
    const start = positions[index]!;
    const end = positions[index + css.length - 1]! + 1;
    if (
      !/(?:^|\n)[ \t]*$/.test(text.slice(from, start)) ||
      !/^[ \t]*(?:\r?\n|$)/.test(text.slice(end))
    )
      continue;
    kept += text.slice(from, start);
    from = end;
    cursor = index + css.length;
  }
  const result = kept + text.slice(from);
  return result.trim() ? result : text;
}
