import {
  mailSearchActivity,
  type VendorMailSearch as VendorMailSearchData,
  type VendorMailSearchRow,
  vendorMailSearchNotice,
} from "@cubby/schemas/mail-coverage";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useId, useRef, useState } from "react";

import {
  CoverageCountLink,
  LastSearched,
  SearchStatusCell,
} from "~/domains/email/ui/mail-coverage/cells";
import {
  ControlledMailImport,
  MailboxControlReason,
} from "~/domains/email/ui/mail-coverage/controlled-import";
import { SearchList } from "~/domains/email/ui/mail-coverage/search-list";
import {
  initialControlledMailDraft,
  type MailCoverageMailbox,
  mailCoverageRefetchInterval,
} from "~/domains/email/ui/mail-coverage/types";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  type CustomSectionPlace,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCount } from "~/lib/number-format";
import { PhoneRows } from "~/ui/domain/phone-rows";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { Overlay } from "~/ui/surfaces/overlay";

const LIST_LABEL = "Mail search by mailbox";
const COLUMNS = [
  { id: "progress", label: "Search progress" },
  { id: "last", label: "Last searched" },
  { id: "found", label: "Emails found" },
  { id: "unlinked", label: "Order emails, unlinked" },
] as const;

/** One line for the fold: work under way, then mail to link, then progress. */
const summaryOf = ({ notice, rows }: VendorMailSearchData): string => {
  if (notice) return vendorMailSearchNotice[notice];
  const activity = rows.map(mailSearchActivity).find((entry) => entry !== null);
  if (activity) return activity.label;
  const unlinked = rows.reduce((sum, row) => sum + row.unlinkedOrderEmails, 0);
  if (unlinked > 0)
    return `${countLabel(unlinked, "order email", { formatted: true })} not linked to a purchase`;
  const searched = rows.filter(
    (row) => row.searchesCompleted === row.searchesTotal,
  ).length;
  return `Searched ${formatCount(searched)} of ${countLabel(rows.length, "mailbox", { formatted: true })}`;
};

/** Whether the section is on screen; a folded one is not, so it never polls. */
function useOnScreen() {
  const ref = useRef<HTMLDivElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) =>
      setOnScreen(entries.at(-1)?.isIntersecting === true),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, onScreen] as const;
}

/** Each member mailbox's search for this Vendor, with the controls to run one. */
export function VendorMailSearch({
  record,
  place,
}: {
  record: DetailRecordOf<"vendor">;
  place: CustomSectionPlace;
}) {
  const isMobile = useIsMobile();
  const [ref, onScreen] = useOnScreen();
  const { data, isPending, error, refetch } = useQuery({
    ...purchaseImport.vendorMailSearch.queryOptions({ vendorId: record.id }),
    refetchInterval: (query) =>
      onScreen ? mailCoverageRefetchInterval(query.state.data) : false,
  });
  const limit = place.rows ?? data?.rows.length ?? 0;
  useReportSectionLoad(place, {
    state: data
      ? data.notice === "no_mailbox"
        ? "empty"
        : "ready"
      : isPending
        ? "pending"
        : "error",
    ...(data && !data.notice
      ? { count: data.rows.length, hasMore: data.rows.length > limit }
      : {}),
    error: error ?? undefined,
    retry: () => void refetch(),
    ...(data ? { summary: summaryOf(data) } : {}),
  });
  return (
    <div ref={ref} className="min-w-0">
      {data ? (
        data.notice ? (
          <p className="text-sm text-muted-foreground">
            {vendorMailSearchNotice[data.notice]}
          </p>
        ) : (
          <MailboxRows
            rows={data.rows.slice(0, limit)}
            mailboxes={data.mailboxes}
            compact={isMobile || place.surface === "inspector"}
          />
        )
      ) : isPending ? (
        <LoadingLine label="Loading mail searches…" />
      ) : null}
    </div>
  );
}

function MailboxRows({
  rows,
  mailboxes,
  compact,
}: {
  rows: readonly VendorMailSearchRow[];
  mailboxes: readonly MailCoverageMailbox[];
  /** A phone or an inspector: a name line and a detail line instead of columns. */
  compact: boolean;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState<string | null>(null);
  const [draft, setDraft] = useState(initialControlledMailDraft);
  const entries = rows.flatMap((row) => {
    const mailbox = mailboxes.find(
      ({ mailboxId }) => mailboxId === row.mailboxId,
    );
    return mailbox ? [{ row, mailbox }] : [];
  });
  const active = entries.find(({ row }) => row.key === importing);
  const partsOf = ({ row, mailbox }: (typeof entries)[number]) => {
    const open = expanded.has(row.key);
    const searchesId = `${id}-${row.memberId}-${row.mailboxId}`;
    return {
      toggle: (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          mobileSize="touch"
          aria-expanded={open}
          aria-controls={open ? searchesId : undefined}
          aria-label={`Searches in ${mailbox.label}`}
          onClick={() =>
            setExpanded((current) => {
              const next = new Set(current);
              if (!next.delete(row.key)) next.add(row.key);
              return next;
            })
          }
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy",
              open && "rotate-90",
            )}
          />
        </Button>
      ),
      name: (
        <>
          <EntityRefLink
            entity="ledgerParty"
            id={mailbox.memberId}
            name={mailbox.memberName}
          />
          <span className="text-muted-foreground">{mailboxName(mailbox)}</span>
        </>
      ),
      progress: (
        <SearchStatusCell
          row={row}
          mailbox={mailbox}
          showLastSearched={false}
        />
      ),
      action: mailbox.canControl ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          mobileSize="touch"
          aria-label={`Search and import from ${mailbox.label}`}
          onClick={() => {
            setDraft(initialControlledMailDraft());
            setImporting(row.key);
          }}
        >
          Search and import
        </Button>
      ) : undefined,
      below:
        open || !mailbox.canControl ? (
          <div className="space-y-2 pt-1 pb-2">
            {mailbox.canControl ? null : (
              <MailboxControlReason mailbox={mailbox} />
            )}
            {open ? (
              <section
                id={searchesId}
                aria-label={`Searches in ${mailbox.label}`}
                className="space-y-2"
              >
                <SearchList row={row} />
              </section>
            ) : null}
          </div>
        ) : undefined,
    };
  };
  return (
    <>
      {compact ? (
        <PhoneRows
          label={LIST_LABEL}
          rows={entries.map((entry) => {
            const { toggle, name, progress, action, below } = partsOf(entry);
            return {
              kind: "row",
              id: entry.row.key,
              media: toggle,
              title: name,
              detail: [
                { id: "progress", node: progress },
                {
                  id: "last",
                  node: <LastSearched row={entry.row} clock="day" />,
                },
                { id: "found", node: <FoundCount row={entry.row} named /> },
                {
                  id: "unlinked",
                  node: <UnlinkedCount row={entry.row} named />,
                },
              ],
              trailing: action,
              below,
            };
          })}
        />
      ) : (
        <RecordList aria-label={LIST_LABEL} columns={COLUMNS}>
          {entries.map((entry) => {
            const { toggle, name, progress, action, below } = partsOf(entry);
            return (
              <RecordRow
                key={entry.row.key}
                leading={toggle}
                primary={name}
                facts={[
                  { ...COLUMNS[0], value: progress },
                  { ...COLUMNS[1], value: <LastSearched row={entry.row} /> },
                  { ...COLUMNS[2], value: <FoundCount row={entry.row} /> },
                  { ...COLUMNS[3], value: <UnlinkedCount row={entry.row} /> },
                ]}
                actions={action}
                detail={below}
              />
            );
          })}
        </RecordList>
      )}
      <Overlay
        open={active !== undefined}
        onOpenChange={(open) => {
          if (!open) setImporting(null);
        }}
        title="Search and import"
        placement="panel"
      >
        {active ? (
          <ControlledMailImport
            key={active.row.key}
            row={active.row}
            mailbox={active.mailbox}
            draft={draft}
            onDraftChange={setDraft}
            titled={false}
          />
        ) : null}
      </Overlay>
    </>
  );
}

/** Known local Emails, linked to that list. `named` says what they are where no header does. */
function FoundCount({
  row,
  named = false,
}: {
  row: VendorMailSearchRow;
  named?: boolean;
}) {
  const text = named
    ? countLabel(row.scanned, "email", { formatted: true })
    : formatCount(row.scanned);
  return row.scanned ? (
    <CoverageCountLink row={row} stage="known">
      {text}
    </CoverageCountLink>
  ) : (
    <StatusText tone="muted">{text}</StatusText>
  );
}

function UnlinkedCount({
  row,
  named = false,
}: {
  row: VendorMailSearchRow;
  named?: boolean;
}) {
  const text = `${formatCount(row.unlinkedOrderEmails)}${named ? " unlinked" : ""}`;
  return row.unlinkedOrderEmails ? (
    <CoverageCountLink row={row} stage="retained">
      <StatusText tone="warning">{text}</StatusText>
    </CoverageCountLink>
  ) : (
    <StatusText tone="muted">{text}</StatusText>
  );
}

/** The mailbox label without the member name its pill already shows. */
const mailboxName = ({ label, memberName }: MailCoverageMailbox) =>
  label.startsWith(`${memberName} · `)
    ? label.slice(memberName.length + 3)
    : label;
