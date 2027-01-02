import type { ReactNode } from "react";

import { Page } from "~/entity/page/page";

/**
 * Shell for the two consent-screen pages. Deliberately plain: these render for
 * signed-out visitors and for Google's review, so they use no app chrome,
 * no data fetching and no auth-dependent state.
 */
export function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  return (
    <Page variant="bare">
      <article className="mx-auto max-w-prose space-y-4 px-4 py-8 text-base leading-relaxed [&_a]:text-link [&_a]:underline [&_a]:underline-offset-2">
        <header className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-foreground-strong">
            {title}
          </h1>
          <p className="text-sm text-muted-foreground">
            Last updated {updated}
          </p>
        </header>
        {children}
      </article>
    </Page>
  );
}
