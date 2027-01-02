import { getRouteApi, Link } from "@tanstack/react-router";

import { BackgroundWorkPage } from "~/domains/activity/ui/background-work-page";
import { OrderExportImport } from "~/domains/activity/ui/order-export-import";
import { RetailerSessions } from "~/domains/activity/ui/retailer-sessions";
import { BrowserCompanionStatus } from "~/domains/browser-companion/ui/browser-companion-status";
import { MailCoveragePage } from "~/domains/email/ui/mail-coverage";
import {
  MemberViewToggle,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { BackgroundOverviewView } from "~/domains/system/ui/background/background-overview-view";
import {
  type BackgroundView,
  type RetailerLane,
  resolveBackgroundView,
} from "~/domains/system/ui/background/background-search";
import {
  ProvidersDetailView,
  ReconciliationDetailView,
} from "~/domains/system/ui/background/providers-detail-view";
import { ScheduledJobsSection } from "~/domains/system/ui/scheduled-jobs";
import { Page } from "~/entity/page/page";
import { Picker } from "~/ui/forms/picker";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const SystemMap = browserOnlyLazy(
  import.meta.env.SSR ? null : () => import("~/domains/system/ui/system-map"),
  () => <output>Loading system map…</output>,
);

const route = getRouteApi("/_authenticated/system/background");

const BACKGROUND_VIEWS = [
  { value: "overview", label: "Overview" },
  { value: "queue", label: "Queue" },
  { value: "mail", label: "Mail coverage" },
  { value: "reconciliation", label: "Reconciliation" },
  { value: "providers", label: "Sources" },
  { value: "retailers", label: "Retailers" },
  { value: "jobs", label: "Scheduled jobs" },
  { value: "map", label: "Map" },
] as const satisfies readonly { value: BackgroundView; label: string }[];

const RETAILER_LANES = [
  { value: "laptop", label: "Retailer visits" },
  { value: "engineering", label: "Extraction review" },
] as const satisfies readonly { value: RetailerLane; label: string }[];

const DRILL_DOWN_LINKS = [
  { label: "Bank transaction triage", to: "/finance/triage" },
  { label: "Decide", to: "/work", search: { tab: "decide" } },
  { label: "Research", to: "/work/research" },
  { label: "Changes", to: "/work/handled" },
  { label: "Runs", to: "/system/runs" },
  { label: "Quality", to: "/system/quality" },
] as const;

export function BackgroundWorkRoutePage() {
  const navigate = route.useNavigate();
  const search = route.useSearch();
  const activeView = resolveBackgroundView(search);
  const memberScope = useMemberScope();
  const showMemberToggle =
    memberScope.showToggle &&
    (activeView === "mail" ||
      activeView === "reconciliation" ||
      activeView === "providers");

  const setView = (next: BackgroundView) => {
    void navigate({
      search: (previous) => ({
        view: next === "overview" ? undefined : next,
        ...(next === "providers"
          ? { provider: previous.provider ?? "shop" }
          : {}),
      }),
    });
  };

  const setRetailerLane = (next: RetailerLane) => {
    void navigate({
      replace: true,
      search: (previous) => ({
        ...previous,
        view: "retailers",
        retailerLane: next === "laptop" ? undefined : next,
      }),
    });
  };

  return (
    <Page
      variant="list"
      deferredBody
      title="Background work"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Picker
            mode="segmented"
            label="Background work view"
            compact
            options={BACKGROUND_VIEWS}
            value={activeView}
            onValueChange={(value) => {
              const next = BACKGROUND_VIEWS.find(
                (option) => option.value === value,
              )?.value;
              if (next) setView(next);
            }}
          />

          <div className="flex min-w-0 flex-wrap items-center gap-3 max-md:w-full">
            {showMemberToggle ? (
              <MemberViewToggle
                view={memberScope.view}
                onChange={memberScope.setView}
              />
            ) : null}
            <nav
              aria-label="Background work drill-downs"
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs max-md:w-full max-md:flex-nowrap max-md:overflow-x-auto max-md:whitespace-nowrap"
            >
              {DRILL_DOWN_LINKS.map((link) => (
                <Link
                  key={link.label}
                  to={link.to}
                  search={"search" in link ? link.search : undefined}
                  className="shrink-0 rounded-chip text-muted-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:inline-flex max-md:min-h-11 max-md:items-center"
                >
                  {link.label}
                </Link>
              ))}
            </nav>
          </div>
        </div>

        {activeView === "overview" ? (
          <BackgroundOverviewView
            initialAccountId={search.accountId}
            onSelectAccountUrl={(accountId) =>
              void navigate({
                replace: true,
                search: (previous) => ({
                  ...previous,
                  accountId: accountId ?? undefined,
                }),
              })
            }
            onOpenProviders={() => setView("providers")}
          />
        ) : activeView === "queue" ? (
          <BackgroundWorkPage />
        ) : activeView === "mail" ? (
          <MailCoveragePage
            vendorId={search.vendor}
            mailboxId={search.mailbox}
            accountId={search.account}
            view={search.mailView}
            onViewChange={(next) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  view: "mail",
                  mailView: next,
                }),
                replace: true,
              })
            }
          />
        ) : activeView === "reconciliation" ? (
          <>
            <ReconciliationDetailView />
            <OrderExportImport />
          </>
        ) : activeView === "providers" ? (
          <ProvidersDetailView
            provider={search.provider ?? "shop"}
            onProviderChange={(provider) =>
              void navigate({
                replace: true,
                search: (previous) => ({
                  ...previous,
                  view: "providers",
                  provider,
                }),
              })
            }
          />
        ) : activeView === "retailers" ? (
          <Stack gap="lg">
            <Picker
              mode="segmented"
              label="Retailer capture view"
              compact
              options={RETAILER_LANES}
              value={search.retailerLane ?? "laptop"}
              onValueChange={(value) => {
                const next = RETAILER_LANES.find(
                  (option) => option.value === value,
                )?.value;
                if (next) setRetailerLane(next);
              }}
            />
            {(search.retailerLane ?? "laptop") === "laptop" ? (
              <>
                <BrowserCompanionStatus
                  onReviewExtractions={() => setRetailerLane("engineering")}
                />
                <RetailerSessions lane="laptop" />
                <OrderExportImport />
                <Disclosure summary="Purchases without a verified account">
                  <RetailerSessions lane="unassigned" />
                </Disclosure>
              </>
            ) : (
              <RetailerSessions lane="engineering" />
            )}
          </Stack>
        ) : activeView === "jobs" ? (
          <ScheduledJobsSection />
        ) : (
          <SystemMap />
        )}
      </Stack>
    </Page>
  );
}
