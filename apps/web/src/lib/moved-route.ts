import { type ParsedLocation, redirect } from "@tanstack/react-router";

/**
 * A page's former path: bookmarks and old links land on its current path with
 * the query string and fragment unchanged.
 */
export const redirectMoved = (
  to: `/${string}`,
  location: Pick<ParsedLocation, "searchStr" | "hash">,
): never => {
  const hash = location.hash.replace(/^#/u, "");
  throw redirect({
    href: `${to}${location.searchStr}${hash ? `#${hash}` : ""}`,
    replace: true,
  });
};
