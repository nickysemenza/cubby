import type { RecipeSource } from "@cubby/schemas/recipe-shared";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { MouseEvent } from "react";
import { match } from "ts-pattern";

import { CookbookIcon } from "~/ui/icons/cookbook.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";

// One place owns how a recipe's source is presented — the book/website
// dispatch, the URL-host parsing, and the icon+link scaffold — so the recipe
// list, compare grid, hero, and spec footnote can't drift on labels or links.

/** Host of a source URL, www-stripped; falls back to the raw string on parse error. */
const sourceHost = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Short label for a recipe source: book title, else the URL host. null ⇒ no source. */
export const sourceLabel = (
  source: RecipeSource | null | undefined,
): string | null =>
  match(source)
    .with({ type: "book" }, (s) => s.book)
    .with({ type: "website" }, (s) => sourceHost(s.url))
    .otherwise(() => null);

/**
 * The recipe-source link scaffold: a cookbook Link for book sources (a plain
 * span when there's no cookbookId), an external anchor for website sources.
 * Renders null for other/absent sources — callers supply their own empty state
 * (guard with {@link sourceLabel}). `text` picks the website label: the host
 * (default) or the full url.
 */
export function RecipeSourceLink({
  source,
  iconSize = 14,
  text = "host",
  className,
  onClick,
}: {
  source: RecipeSource | null | undefined;
  iconSize?: number;
  text?: "host" | "url";
  className?: string;
  onClick?: (e: MouseEvent) => void;
}) {
  const rowCn = cn("flex min-w-0 items-center gap-2", className);
  return match(source)
    .with({ type: "book" }, (s) => {
      const body = (
        <>
          <CookbookIcon
            size={iconSize}
            aria-hidden="true"
            className="shrink-0"
          />
          <span className="truncate" title={s.book}>
            {s.book}
          </span>
        </>
      );
      return s.cookbookId ? (
        // oxlint-disable-next-line cubby/no-raw-entity-shortcode -- a composed source row (icon + book), not a record name
        <Link
          to="/cookbooks/$shortcode"
          params={{ shortcode: s.cookbookId }}
          className={cn(rowCn, "hover:underline")}
          onClick={onClick}
        >
          {body}
        </Link>
      ) : (
        <span className={rowCn}>{body}</span>
      );
    })
    .with({ type: "website" }, (s) => {
      const hostOrUrl = text === "url" ? s.url : sourceHost(s.url);
      return (
        <a
          href={s.url}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(rowCn, "hover:underline")}
          onClick={onClick}
        >
          <ExternalLinkIcon
            size={iconSize}
            aria-hidden="true"
            className="shrink-0"
          />
          <span className="truncate" title={hostOrUrl}>
            {hostOrUrl}
          </span>
          <span className="sr-only"> (opens in new tab)</span>
        </a>
      );
    })
    .otherwise(() => null);
}
