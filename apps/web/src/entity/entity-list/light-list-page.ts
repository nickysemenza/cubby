import { createServerOnlyFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";

/** Opts one browser into the light list page; absent means the full page. */
export const LIGHT_LIST_PAGE_COOKIE = "cubby_light_list_page";

/**
 * A list route's `ssr` option while light pages are on trial. With the cookie,
 * the server still checks sign-in and sends the shell and title, but skips the
 * list's metadata, read and render; the browser runs the same loader instead.
 */
export const lightListPageSsr = createServerOnlyFn(
  () => getCookie(LIGHT_LIST_PAGE_COOKIE) !== "1",
);
