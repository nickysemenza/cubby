import { useLocation, useParams } from "@tanstack/react-router";
import { cn } from "cn";

import { hubTabForPath } from "~/entity/navigation/hubs";
import {
  hubRowVisibility,
  navLeafForPath,
} from "~/entity/navigation/nav-items";
import { readRecordOpening } from "~/entity/navigation/record-opening-state";
import { PageBand } from "~/entity/page/entity-page-header";
import { RecordTitle } from "~/entity/page/record-title";
import { useDocumentTitle } from "~/lib/hooks/use-document-title";
import { MediaCover } from "~/ui/domain/media-cover";
import {
  DashboardSectionLoading,
  DetailSpecPlateLoading,
} from "~/ui/primitives/loading-skeletons";
import { PageWrapper } from "~/ui/surfaces/page-header";
import { Panel } from "~/ui/surfaces/panel";

/** Router-wide default pending component (see `defaultPendingComponent`).
 * Shown during a route transition when the destination isn't ready yet — most
 * visibly on mobile, where there's no hover to preload the chunk before the tap.
 * Detail routes override this with `DetailPagePending`; ordinary routes retain
 * their destination name and the ruled dashboard/ledger cadence. */
export function RoutePending() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const hubTab = hubTabForPath(pathname);
  const destination =
    hubTab?.tab.name ?? navLeafForPath(pathname)?.label ?? "Cubby";
  const hubRow = hubRowVisibility(pathname);
  const label = `Loading ${destination.toLocaleLowerCase()}…`;

  return (
    <>
      {/* The shell's hub row, where it shows, names the page meanwhile. */}
      {hubRow !== "always" && (
        <PageBand
          className={cn(
            hubRow === "unlabelled" && "hidden md:hidden sidebar-labelled:flex",
          )}
        >
          <header>
            <h1 className="heading-page">{destination}</h1>
          </header>
        </PageBand>
      )}
      <PageWrapper className="md:pt-0">
        <DashboardSectionLoading label={label} />
      </PageWrapper>
    </>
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
          <header className="record-title flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 pt-6">
            {hint?.image && <MediaCover images={[hint.image]} size={56} />}
            <div className="min-w-0 flex-1 basis-64 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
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
          <Panel tone="record" className="record-card-flush">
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
