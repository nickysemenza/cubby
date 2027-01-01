import { runShortcode } from "@cubby/schemas/identifiers";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";

import { HandledPage } from "~/domains/activity/ui/handled-page";
import { WorkPage, WorkQuestion } from "~/domains/activity/ui/work-page";
import { LikelyDuplicatesList } from "~/entity/machinery/likely-duplicates-list";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import { ClusterRecords } from "~/entity/machinery/needs-you";
import { Page } from "~/entity/page/page";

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

const workRoute = getRouteApi("/_authenticated/work/");

export function WorkRoutePage() {
  const { from, cluster, question, tab, domain, piRecord, piRun, ...ledger } =
    workRoute.useSearch();
  const navigate = workRoute.useNavigate();
  const isDuplicatesView = isLikelyDuplicatesCluster(cluster);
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
            Back to Needs you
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
        <WorkPage
          piRecord={piRecord}
          piRun={piRun}
          domain={domain}
          setDomain={(next) =>
            void navigate({
              search: (previous) => ({
                ...previous,
                domain: next,
                cluster: undefined,
                question: undefined,
              }),
            })
          }
          onStarted={(run) =>
            void navigate({
              search: { tab: "decide", piRun: runShortcode.parse(run) },
            })
          }
          fromRetiredJobs={from === "jobs"}
          tab={tab ?? (piRecord || piRun || domain ? "decide" : "ledger")}
          ledger={ledger}
          setLedger={(patch, replace) =>
            void navigate({
              replace,
              search: (previous) => ({ ...previous, ...patch }),
            })
          }
          setTab={(next) =>
            void navigate({
              search: {
                tab: next === "ledger" ? undefined : next,
                ...(next === "decide" && domain ? { domain } : {}),
              },
            })
          }
        />
      )}
    </Page>
  );
}
