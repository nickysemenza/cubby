import { useLocation, useParams } from "@tanstack/react-router";

import { EntityCover } from "~/entity/components/entity-cover";
import { hubTabForPath } from "~/entity/navigation/hubs";
import { completeNavLeaves, findActiveTo } from "~/entity/navigation/nav-items";
import { readRecordOpening } from "~/entity/navigation/record-opening-state";
import { RecordTitle } from "~/entity/page/record-title";
import {
  DashboardSectionLoading,
  DetailSpecPlateLoading,
} from "~/ui/feedback/loading-skeletons";
import { useDocumentTitle } from "~/ui/hooks/use-document-title";
import { PageWrapper } from "~/ui/layout/page-wrapper";
import { Panel } from "~/ui/layout/panel";

/** Router-wide default pending component (see `defaultPendingComponent`).
 * Shown during a route transition when the destination isn't ready yet — most
 * visibly on mobile, where there's no hover to preload the chunk before the tap.
 * Detail routes override this with `DetailPagePending`; ordinary routes retain
 * their destination name and the ruled dashboard/ledger cadence. */
export function RoutePending() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const hubTab = hubTabForPath(pathname);
  const activeTo = findActiveTo(pathname);
  const destination =
    hubTab?.tab.name ??
    completeNavLeaves.find((item) => item.to === activeTo)?.label ??
    "Cubby";
  const label = `Loading ${destination.toLocaleLowerCase()}…`;

  return (
    <PageWrapper>
      {/* A hub tab's name and tabs stay in the shell's hub row meanwhile. */}
      {!hubTab && (
        <header className="border-b bg-card px-4 py-4">
          <h1 className="font-heading text-2xl font-semibold">{destination}</h1>
        </header>
      )}
      <DashboardSectionLoading label={label} />
    </PageWrapper>
  );
}

/** Standard pending/loading component for detail pages. Mirrors the real
 * ruled specification plate so the transition retains record identity. */
export function DetailPagePending() {
  const id = useParams({
    strict: false,
    select: (params) => params.shortcode ?? params.id,
  });
  const historyState = useLocation({ select: ({ state }) => state });
  const hint = id ? readRecordOpening(historyState, id) : undefined;
  const title = hint?.title || id;
  useDocumentTitle(title);

  if (!title)
    return (
      <PageWrapper>
        <DetailSpecPlateLoading label="Loading record details…" />
      </PageWrapper>
    );
  return (
    <PageWrapper layout="full">
      <div data-record-page>
        <div className="record-workspace">
          <header className="record-title flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 pt-7">
            {hint?.image && <EntityCover images={[hint.image]} size={56} />}
            <div className="min-w-0 flex-1 basis-64 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                <RecordTitle>{title}</RecordTitle>
                {id !== title && (
                  <span className="flex min-h-11 items-center rounded-full bg-muted px-2 font-mono text-xs text-muted-foreground md:min-h-(--pill-height)">
                    {id}
                  </span>
                )}
              </div>
              {hint?.context && (
                <p className="text-xs/4 text-muted-foreground">
                  {hint.context}
                </p>
              )}
            </div>
          </header>
          <Panel tone="record" className="record-glance">
            <DetailSpecPlateLoading
              label={`Loading ${title} details…`}
              showHeading={false}
            />
          </Panel>
        </div>
      </div>
    </PageWrapper>
  );
}
