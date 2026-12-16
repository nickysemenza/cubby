import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { RecordPillHost } from "~/ui/domain/record-pill";

// Match candidate tokens in prose; parseShortcode owns the actual code rules.
const candidate = /(^|[^A-Z0-9_/-])([A-Z]+-[A-Z0-9]+)(?![A-Z0-9_-])/gi;

/** Link shortcode tokens in displayed prose, while leaving surrounding text intact. */
export function ShortcodeProse({ children }: { children: string }): ReactNode {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of children.matchAll(candidate)) {
    const code = match[2];
    if (!code || match.index === undefined) continue;
    const start = match.index + (match[1]?.length ?? 0);
    const parsed = parseShortcode(code);
    if (!parsed || !isBrowserRoutedEntity(parsed.type)) continue;
    if (start > end) parts.push(children.slice(end, start));
    parts.push(
      <EntityRefLink key={start} entity={parsed.type} id={parsed.shortcode} />,
    );
    end = start + code.length;
  }
  if (end === 0) return children;
  if (end < children.length) parts.push(children.slice(end));
  return <RecordPillHost host="prose">{parts}</RecordPillHost>;
}
