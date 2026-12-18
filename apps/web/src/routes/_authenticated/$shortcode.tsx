/**
 * Shortcode landing route — the compact URL a QR label or a typed code lands on.
 *
 * Handles `/LOC-A3F2`, `/PRD-X7K9`, and every other prefix, plus the pre-cutover
 * single-letter forms (`/L-A3F2`) that are printed on labels already stuck to
 * things. `parseShortcode` canonicalizes those, so a legacy scan ends up at the
 * same canonical URL as a fresh one — never at a uuid.
 *
 * Every recognized code redirects to its entity-scoped canonical detail URL.
 * The prefix alone names the entity; the detail route owns lookup and 404s.
 */

import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { ShortcodeNotFoundPage } from "#web/route-page/shell/ui/pages/shortcode-not-found-page";
import { looksLikeShortcode } from "~/domains/shell/ui/pages/looks-like-shortcode";
import {
  entityDetailParams,
  entityIdentity,
  isBrowserRoutedEntity,
} from "~/entity/entity-identity";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import { pageTitle, shortcodeHead } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

export const Route = createFileRoute("/_authenticated/$shortcode")({
  loader: ({ params, location }) => {
    // A retired Job code on an old link or bookmark: Jobs have no public record now.
    if (/^JOB-/iu.test(params.shortcode))
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/work",
        search: { from: "jobs" },
        replace: true,
      });
    const parsed = parseShortcode(params.shortcode);
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!parsed || !isBrowserRoutedEntity(parsed.type)) throw notFound();

    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: entityIdentity[parsed.type].routes.detail,
      params: entityDetailParams(parsed.shortcode),
      search: (previous) => previous,
      hash: location.hash || undefined,
      replace: true,
    });
  },
  pendingComponent: DetailPagePending,
  errorComponent: RouteErrorComponent,
  notFoundComponent: ShortcodeNotFoundPage,
  head: ({ params }) =>
    looksLikeShortcode(params.shortcode)
      ? shortcodeHead({ params })
      : { meta: [{ title: pageTitle("Page not found") }] },
});
