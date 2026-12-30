import { getRouteApi } from "@tanstack/react-router";

import { MailCoveragePage } from "~/domains/email/ui/mail-coverage";
import {
  MemberViewToggle,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { SourcesObservability } from "~/domains/system/ui/sources/sources-observability";
import {
  resolveHistorySource,
  resolveSourcesView,
  type SourcesView,
} from "~/domains/system/ui/sources/sources-search";
import { Page } from "~/entity/page/page";
import { Picker } from "~/ui/forms/picker";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/system/sources");

const SOURCES_VIEWS = [
  { value: "overview", label: "Overview" },
  { value: "mail", label: "Mail" },
  { value: "reconciliation", label: "Reconciliation" },
  { value: "history", label: "History" },
] as const satisfies readonly { value: SourcesView; label: string }[];

export function SourcesPage() {
  const navigate = route.useNavigate();
  const search = route.useSearch();
  const activeView = resolveSourcesView(search);
  const memberScope = useMemberScope();

  const setView = (next: SourcesView) => {
    void navigate({
      search: (previous) => ({
        ...previous,
        view: next === "overview" ? undefined : next,
        // The row open in Overview is the source History opens on.
        historySource:
          next === "history" ? resolveHistorySource(previous) : undefined,
        ...(next !== "overview"
          ? {
              source: undefined,
              focus: undefined,
            }
          : {
              vendor: undefined,
              mailbox: undefined,
              account: undefined,
              mailView: undefined,
            }),
      }),
    });
  };

  return (
    <Page
      variant="list"
      deferredBody
      title="Sources"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Picker
            mode="segmented"
            label="Sources view"
            compact
            options={SOURCES_VIEWS}
            value={activeView}
            onValueChange={(value) => {
              const next = SOURCES_VIEWS.find(
                (option) => option.value === value,
              )?.value;
              if (next) setView(next);
            }}
          />
          {memberScope.showToggle ? (
            <MemberViewToggle
              view={memberScope.view}
              onChange={memberScope.setView}
            />
          ) : null}
        </div>
        <SourcesObservability
          view={activeView}
          selectedSource={search.source}
          focus={search.focus}
          onSelectSource={(next) =>
            void navigate({
              replace: true,
              search: (previous) => ({
                ...previous,
                source: next ?? undefined,
                ...(next === null ? { focus: undefined } : {}),
              }),
            })
          }
          onFocusChange={(next) =>
            void navigate({
              replace: true,
              search: (previous) => ({
                ...previous,
                focus: next ?? undefined,
              }),
            })
          }
          onViewChange={setView}
          historySource={resolveHistorySource(search)}
          onHistorySourceChange={(next) =>
            void navigate({
              replace: true,
              search: (previous) => ({
                ...previous,
                historySource: next,
                // An older link's row would otherwise reopen in Overview.
                source: undefined,
                focus: undefined,
              }),
            })
          }
          mailCoverage={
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
          }
        />
      </Stack>
    </Page>
  );
}
