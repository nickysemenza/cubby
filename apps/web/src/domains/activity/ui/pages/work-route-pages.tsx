import { runShortcode } from "@cubby/schemas/identifiers";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";

import { HandledPage } from "~/domains/activity/ui/handled-page";
import { WorkPage, WorkQuestion } from "~/domains/activity/ui/work-page";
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
  const { from, cluster, question, tab, piRecord, piRun } =
    workRoute.useSearch();
  const navigate = workRoute.useNavigate();
  return (
    <Page
      variant="list"
      title={question ? "Review question" : cluster ? "Review group" : "Work"}
      layout="full"
      bodyGutter="standard"
    >
      {question || cluster ? (
        <>
          <Link to="/work" search={{}} className="text-link hover:underline">
            Back to Needs you
          </Link>
          {question ? (
            <WorkQuestion
              key={question}
              question={question}
              cluster={cluster}
            />
          ) : (
            cluster && <ClusterRecords key={cluster} cluster={cluster} />
          )}
        </>
      ) : (
        <WorkPage
          piRecord={piRecord}
          piRun={piRun}
          onStarted={(run) =>
            void navigate({ search: { piRun: runShortcode.parse(run) } })
          }
          fromRetiredJobs={from === "jobs"}
          tab={tab ?? "decide"}
          setTab={(next) =>
            void navigate({
              search: { tab: next === "decide" ? undefined : next },
            })
          }
        />
      )}
    </Page>
  );
}
