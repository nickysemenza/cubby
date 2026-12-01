import { entitySchema } from "@cubby/schemas/entity";
import { ArrowsLeftRightIcon } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { BankIcon } from "@phosphor-icons/react/dist/csr/Bank";
import { CheckSquareIcon } from "@phosphor-icons/react/dist/csr/CheckSquare";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { GitMergeIcon } from "@phosphor-icons/react/dist/csr/GitMerge";
import { HandPalmIcon } from "@phosphor-icons/react/dist/csr/HandPalm";
import { HourglassIcon } from "@phosphor-icons/react/dist/csr/Hourglass";
import { LightbulbIcon } from "@phosphor-icons/react/dist/csr/Lightbulb";
import { PackageIcon } from "@phosphor-icons/react/dist/csr/Package";
import { ReceiptIcon } from "@phosphor-icons/react/dist/csr/Receipt";
import type { Icon } from "@phosphor-icons/react/dist/lib/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode, type RefObject } from "react";

import type { TodayKind, TodayRow } from "~/contracts/today.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityCommands } from "~/entity/editing/use-entity-commands";
import { entityDetailFor } from "~/entity/entity-detail";
import {
  MachineryPanelFor,
  useMachinery,
} from "~/entity/machinery/record-machinery";
import { RecordProposals } from "~/entity/suggestions/queue/record-proposals";
import { SuggestionActions } from "~/entity/suggestions/queue/suggestion-actions";
import { SuggestionEvidence } from "~/entity/suggestions/queue/suggestion-evidence";
import {
  acceptItem,
  dismissItem,
  wrongItem,
} from "~/entity/suggestions/queue/suggestion-review";
import {
  SuggestionReviewProvider,
  useSuggestionReview,
} from "~/entity/suggestions/queue/suggestion-review-context";
import { WhatChanges } from "~/entity/suggestions/queue/suggestion-values";
import { DuplicateClaimDialog } from "~/features/finance/duplicate-claim-actions";
import { FinancialBookingCorrectionReview } from "~/features/finance/financial-booking-correction-review";
import { FinancialBookingReview } from "~/features/finance/financial-booking-review";
import { MatchStatementDialog } from "~/features/purchase/match-statement";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordPillHost } from "~/ui/records/record-pill";
import { Description } from "~/ui/text/description";

/** Each kind's chip label and list glyph. */
export const TODAY_KINDS = {
  overdue_task: { label: "Overdue tasks", icon: CheckSquareIcon },
  aging_evidence: { label: "Waiting", icon: HourglassIcon },
  booking: { label: "Booking", icon: ReceiptIcon },
  statement_match: { label: "Statement match", icon: BankIcon },
  transfer_pair: { label: "Transfers", icon: ArrowsLeftRightIcon },
  product_merge: { label: "Same product?", icon: GitMergeIcon },
  duplicate_claim: { label: "Duplicates", icon: CopyIcon },
  suggestion: { label: "Suggestions", icon: LightbulbIcon },
  member_hold: { label: "Your call", icon: HandPalmIcon },
  shelf_triage: { label: "Shelf triage", icon: PackageIcon },
} satisfies Record<TodayKind, { label: string; icon: Icon }>;

/**
 * What the open card answers a key with. A card registers only what it can do
 * in place; the list falls back to the row's `open` target.
 */
export type CardHandlers = {
  accept?: () => void;
  reject?: () => void;
  edit?: () => void;
};

type BodyProps = {
  row: TodayRow;
  handlers: RefObject<CardHandlers>;
  /** The card's own region, where `edit` puts focus on the existing editor. */
  body: RefObject<HTMLDivElement | null>;
  /** The member answered this row; it leaves the list. */
  onSettled: () => void;
};

function useCardHandlers(
  handlers: RefObject<CardHandlers>,
  current: CardHandlers,
) {
  // Registered after every commit so a key always reaches the latest closure.
  useEffect(() => {
    handlers.current = current;
    return () => {
      handlers.current = {};
    };
  });
}

/** Moves focus to the card's first control: the existing editor confirms there. */
const focusEditor = (body: RefObject<HTMLDivElement | null>) =>
  body.current
    ?.querySelector<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), [role=combobox], a[href]",
    )
    ?.focus();

const CardLoading = ({ label }: { label: string }) => (
  <div aria-busy="true" aria-label={label} className="grid gap-2">
    <Skeleton className="h-4 w-2/3" />
    <Skeleton className="h-4 w-1/2" />
  </div>
);

/** A plain Suggestion: its change, its evidence and the queue's own actions. */
function SuggestionBody(props: BodyProps & { suggestionId: string }) {
  const { row, suggestionId } = props;
  const recordId = row.subject?.id;
  const query = useQuery({
    ...suggestions.list.queryOptions({
      recordIds: recordId ? [recordId] : [],
      limit: 50,
    }),
    enabled: recordId !== undefined,
  });
  if (!recordId) return null;
  if (query.isPending) return <CardLoading label="Loading the suggestion" />;
  if (query.isError)
    return (
      <ErrorDisplay
        error={query.error}
        title="this suggestion"
        onRetry={() => void query.refetch()}
      />
    );
  const suggestion = query.data.items.find(
    (item) => item.suggestionId === suggestionId || item.id === suggestionId,
  );
  if (!suggestion)
    return <Description>This suggestion is no longer pending.</Description>;
  // Accept writes exactly the effect the report listed, so a Suggestion that
  // changed since the report was read is refreshed instead of accepted.
  if (
    "fingerprint" in props.row.source &&
    props.row.source.fingerprint !== suggestion.fingerprint
  )
    return <StaleSuggestion onSettled={props.onSettled} />;
  return (
    <SuggestionReviewProvider scope={suggestion.id}>
      <SuggestionReview {...props} suggestion={suggestion} />
    </SuggestionReviewProvider>
  );
}

function StaleSuggestion({ onSettled }: { onSettled: () => void }) {
  return (
    <div className="grid justify-items-start gap-2 text-sm">
      <Description>
        This suggestion changed after the list loaded. It comes back with its
        new value when Today refreshes.
      </Description>
      <Button size="sm" variant="outline" onClick={onSettled}>
        Skip
      </Button>
    </div>
  );
}

function SuggestionReview({
  suggestion,
  handlers,
  body,
  onSettled,
}: BodyProps & {
  suggestion: Parameters<typeof acceptItem>[0];
}) {
  const { review } = useSuggestionReview();
  const settle = async (build: Parameters<typeof review>[1]) => {
    const failures = await review([suggestion], build);
    if (failures.length === 0) onSettled();
  };
  // As the queue's own buttons: Keep records the suggestion as wrong while a
  // current value stands; otherwise the row is dismissed.
  const keepsCurrent =
    suggestion.family === "field" &&
    suggestion.evidence.currentValue !== null &&
    suggestion.evidence.currentValue !== "" &&
    wrongItem(suggestion) !== null;
  useCardHandlers(handlers, {
    accept: () => void settle(acceptItem),
    reject: () => void settle(keepsCurrent ? wrongItem : dismissItem),
    edit: () => focusEditor(body),
  });
  return (
    <RecordPillHost host="prose">
      <div className="grid gap-2 text-sm">
        <div className="min-w-0">
          <WhatChanges row={suggestion} />
        </div>
        {/* The evidence block carries a table row's indent; the card has none. */}
        <div className="-mr-3 -ml-12">
          <SuggestionEvidence row={suggestion} />
        </div>
        <div className="flex justify-start">
          <SuggestionActions suggestion={suggestion} />
        </div>
      </div>
    </RecordPillHost>
  );
}

/**
 * Transfer pairs and product merges: the record's own pending Suggestions, with
 * the reconciler's Same/Different and the merge review's survivor choice.
 */
function ProposalsBody({ row, handlers, body }: BodyProps) {
  useCardHandlers(handlers, { edit: () => focusEditor(body) });
  if (!row.subject) return null;
  return <RecordProposals id={row.subject.id} />;
}

function TaskBody({
  taskId,
  handlers,
  onSettled,
}: BodyProps & { taskId: string }) {
  const commands = useEntityCommands("task");
  const [error, setError] = useState<unknown>(null);
  const complete = async () => {
    setError(null);
    try {
      const outcome = await commands.bulkUpdate([taskId], { status: "done" });
      if (outcome.ok) onSettled();
      else
        setError(
          new Error(outcome.issues.map((issue) => issue.message).join("\n")),
        );
    } catch (caught) {
      setError(caught);
    }
  };
  useCardHandlers(
    handlers,
    commands.isPending ? {} : { accept: () => void complete() },
  );
  return error ? (
    <ErrorDisplay live="alert" error={error} onRetry={() => void complete()} />
  ) : null;
}

/** The transaction's own booking editor: preview, then commit the validated draft. */
function BookingBody({
  transactionId,
  handlers,
  body,
}: BodyProps & { transactionId: string }) {
  const query = useQuery(
    entityDetailFor("financialTransaction").queryOptions(transactionId),
  );
  useCardHandlers(handlers, { edit: () => focusEditor(body) });
  if (query.isPending) return <CardLoading label="Loading the transaction" />;
  if (query.isError)
    return (
      <ErrorDisplay
        error={query.error}
        title="this transaction"
        onRetry={() => void query.refetch()}
      />
    );
  if (!query.data)
    return <Description>This transaction is no longer on record.</Description>;
  return query.data.allocations.length === 0 ? (
    <FinancialBookingReview transaction={query.data} />
  ) : (
    <FinancialBookingCorrectionReview transaction={query.data} />
  );
}

function StatementMatchBody({
  purchaseId,
  handlers,
}: BodyProps & { purchaseId: string }) {
  const [open, setOpen] = useState(false);
  useCardHandlers(handlers, { edit: () => setOpen(true) });
  return (
    <>
      <div>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Match statement activity…
        </Button>
      </div>
      <MatchStatementDialog
        purchaseId={purchaseId}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

function DuplicateClaimBody({ row, handlers }: BodyProps) {
  const [open, setOpen] = useState(false);
  useCardHandlers(handlers, { edit: () => setOpen(true) });
  return (
    <>
      <div>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Choose keeper…
        </Button>
      </div>
      <DuplicateClaimDialog
        entity={duplicateClaimEntity(row)}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/** The detector a duplicate claim row came from names which records repair it. */
function duplicateClaimEntity(row: TodayRow) {
  const reason = row.open?.search?.reason;
  return Array.isArray(reason) &&
    reason.includes("duplicateFinancialAccountSourceAliases")
    ? "financialAccount"
    : "financialTransaction";
}

/** A machinery cluster's record: its gaps with their own decisions. */
function MachineryBody({ row, handlers, body }: BodyProps) {
  const entity = entitySchema.safeParse(row.subject?.entity).data;
  const target = entity && row.subject ? { entity, id: row.subject.id } : null;
  const read = useMachinery(
    target ?? { entity: "product", id: "" },
    target !== null,
  );
  useCardHandlers(handlers, { edit: () => focusEditor(body) });
  if (!target) return null;
  if (read.isPending) return <CardLoading label="Loading this record's work" />;
  if (read.isError)
    return (
      <ErrorDisplay
        error={read.error}
        title="this record's work"
        onRetry={() => void read.refetch()}
      />
    );
  return read.data.machinery ? (
    <MachineryPanelFor
      target={target}
      read={read.data.machinery}
      scope="record"
    />
  ) : null;
}

/** The existing renderer for the record a row's `source` names. */
export function NeedsYouCardBody(props: BodyProps): ReactNode {
  const { row } = props;
  const { source } = row;
  // Before the pair check: a duplicate claim's source is its finding key.
  if (row.kind === "duplicate_claim") return <DuplicateClaimBody {...props} />;
  // A pair is reviewed among its record's proposals, whichever key names it.
  if (
    row.kind === "transfer_pair" ||
    row.kind === "product_merge" ||
    "transferPairKey" in source ||
    "mergeKey" in source
  )
    return <ProposalsBody {...props} />;
  if ("suggestionId" in source)
    return <SuggestionBody {...props} suggestionId={source.suggestionId} />;
  if ("taskId" in source) return <TaskBody {...props} taskId={source.taskId} />;
  if ("purchaseId" in source)
    return <StatementMatchBody {...props} purchaseId={source.purchaseId} />;
  if ("financialTransactionId" in source)
    return (
      <BookingBody {...props} transactionId={source.financialTransactionId} />
    );
  if ("cluster" in source) return <MachineryBody {...props} />;
  return null;
}

/** The subject record as its named link. */
export function NeedsYouSubject({ row }: { row: TodayRow }) {
  const entity = entitySchema.safeParse(row.subject?.entity).data;
  if (!row.subject || !entity) return null;
  return (
    <RecordPillHost host="prose">
      <EntityRefLink
        entity={entity}
        id={row.subject.id}
        name={row.subject.label || undefined}
      />
    </RecordPillHost>
  );
}
