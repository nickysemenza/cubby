import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";

import { HandledPage } from "~/domains/activity/ui/handled-page";
import { WorkAllRecords } from "~/domains/activity/ui/work-all-records";
import { WorkChecklists } from "~/domains/activity/ui/work-checklists";
import { WorkPage, WorkQuestion } from "~/domains/activity/ui/work-page";
import { WorkReceipts } from "~/domains/activity/ui/work-receipts";
import { LikelyDuplicatesList } from "~/entity/machinery/likely-duplicates-list";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import { ClusterRecords } from "~/entity/machinery/needs-you";
import { Page } from "~/entity/page/page";
import { buttonVariants } from "~/ui/primitives/button";

const handledRoute = getRouteApi("/_authenticated/work/handled");

export function HandledRoutePage() {
  const search = handledRoute.useSearch();
  const navigate = useNavigate();
  return (
    <HandledPage
      search={search}
      onSearch={(patch, replace = false) =>
        void navigate({
          to: ".",
          replace,
          search: (previous) => ({ ...previous, ...patch }),
        })
      }
    />
  );
}

const rootRoute = getRouteApi("__root__");
const workRoute = getRouteApi("/_authenticated/work/");

export function WorkRoutePage() {
  const {
    from,
    cluster,
    question,
    tab,
    domain,
    piRecord,
    piRun,
    recordType,
    recordQuery,
    peekRecord,
    recordsView,
    recordPage,
    ...ledger
  } = workRoute.useSearch();
  const nativeWorkspace = rootRoute.useSearch({
    select: (search) => search.nativeWorkspace,
  });
  const navigate = workRoute.useNavigate();
  const isDuplicatesView = isLikelyDuplicatesCluster(cluster);
  const isRecordsTab = tab === "records";
  const isChecklistsTab = tab === "checklists";
  const isReceiptsTab = tab === "receipts";
  const isQueueTab = !isRecordsTab && !isChecklistsTab && !isReceiptsTab;
  return (
    <Page
      variant="list"
      title={
        isDuplicatesView
          ? "Likely duplicates"
          : question
            ? "Review question"
            : cluster
              ? "Review group"
              : "Work"
      }
      layout="full"
      bodyGutter="standard"
    >
      {question || cluster ? (
        <>
          <Link
            to="/work"
            search={{ tab: "decide", domain }}
            className="text-link hover:underline"
          >
            Back to Work
          </Link>
          {isDuplicatesView ? (
            <LikelyDuplicatesList domain={domain} showHeader={false} />
          ) : question ? (
            <WorkQuestion
              key={question}
              question={question}
              cluster={cluster}
              domain={domain}
            />
          ) : (
            cluster && (
              <ClusterRecords
                key={`${cluster}:${domain ?? "all"}`}
                cluster={cluster}
                domain={domain}
              />
            )
          )}
        </>
      ) : (
        <>
          {nativeWorkspace && (
            <nav
              aria-label="Work views"
              className="mb-3 flex flex-wrap gap-1 border-b border-hairline-soft pt-2 pb-2"
            >
              {(
                [
                  {
                    tab: undefined,
                    label: "Tasks and decisions",
                    active: isQueueTab,
                  },
                  {
                    tab: "records",
                    label: "All records",
                    active: isRecordsTab,
                  },
                  {
                    tab: "checklists",
                    label: "Checklists",
                    active: isChecklistsTab,
                  },
                  {
                    tab: "receipts",
                    label: "Receipts",
                    active: isReceiptsTab,
                  },
                ] as const
              ).map(({ tab, label, active }) => (
                <Link
                  key={label}
                  to="/work"
                  search={(previous) => ({
                    ...previous,
                    tab,
                    piRecord: undefined,
                    piRun: undefined,
                  })}
                  aria-current={active ? "page" : undefined}
                  className={buttonVariants({
                    variant: active ? "secondary" : "ghost",
                    size: "sm",
                  })}
                >
                  {label}
                </Link>
              ))}
            </nav>
          )}
          {piRecord || piRun ? (
            <div
              role="note"
              className="mb-3 block text-sm text-muted-foreground"
            >
              Pi chat has moved to connected apps. You can open the record from
              Work.
            </div>
          ) : null}
          {isChecklistsTab ? (
            <WorkChecklists />
          ) : isReceiptsTab ? (
            <WorkReceipts />
          ) : isRecordsTab ? (
            <WorkAllRecords
              search={{
                recordType,
                recordQuery,
                peekRecord,
                recordsView,
                recordPage,
              }}
              onSearch={(patch, replace) =>
                void navigate({
                  replace,
                  resetScroll: false,
                  search: (previous) => ({
                    ...previous,
                    tab: "records",
                    ...patch,
                  }),
                })
              }
              onOpenInQueue={({ id, item }) =>
                void navigate({
                  search: { record: id, ...(item ? { item } : {}) },
                })
              }
            />
          ) : (
            <WorkPage
              fromRetiredJobs={from === "jobs"}
              tab={tab === "laptop" || tab === "engineering" ? tab : "ledger"}
              ledger={{
                ...ledger,
                domain,
                record: ledger.record ?? piRecord ?? piRun,
                state:
                  ledger.state ??
                  (tab === "decide" || domain ? "decision" : undefined),
              }}
              setLedger={(patch, replace) =>
                void navigate({
                  replace,
                  resetScroll: false,
                  search: (previous) => ({
                    ...previous,
                    ...patch,
                    tab: undefined,
                    piRecord: undefined,
                    piRun: undefined,
                  }),
                })
              }
              setTab={(next) =>
                void navigate({
                  search: { tab: next === "ledger" ? undefined : next },
                })
              }
            />
          )}
        </>
      )}
    </Page>
  );
}
