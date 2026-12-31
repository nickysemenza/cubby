import type {
  MailCoverage,
  MailCoverageRow,
  MailCoverageView,
  OrderCoverageLead,
} from "@cubby/schemas/mail-coverage";
import {
  compareMailCoverageRowsByUrgency,
  mailCoverageRowInView,
} from "@cubby/schemas/mail-coverage";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  functionalUpdate,
  type OnChangeFn,
  type RowSelectionState,
} from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useMemberScope } from "~/domains/ledger-party/ui/member-scope";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { shiftPlainDate } from "~/lib/household-date";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";

import { useBatchControlledMailImport } from "./controlled-import";
import { buildMailCoverageInspector } from "./inspector";
import { HouseholdMailControls, MailboxHealthCards } from "./mailbox-health";
import {
  ChargesTable,
  ShopOrdersTable,
  UnknownSendersTable,
  VendorCoverageTable,
} from "./tables";
import {
  initialBatchControlledMailDraft,
  initialControlledMailDraft,
  MAIL_VIEWS,
  mailCoverageRefetchInterval,
  needsAttribution,
  normalizeVendorRowSelection,
  resolveActiveMailView,
  sameRowSelection,
  selectedDistinctVendorRows,
  SHOP_ORDER_SEARCH_WINDOW_DAYS,
  type ChargeGapRow,
  type Selection,
} from "./types";

export type MailCoveragePageProps = {
  vendorId?: string;
  mailboxId?: string;
  accountId?: string;
  view?: MailCoverageView;
  onViewChange?: (view: MailCoverageView) => void;
};

export function MailCoveragePage(props: MailCoveragePageProps) {
  return (
    <QuerySection title="Order coverage" fallback={<MailCoveragePlaceholder />}>
      <MailCoverageContent {...props} />
    </QuerySection>
  );
}

/** Mailbox health above the coverage ledger, as static boxes. */
function MailCoveragePlaceholder() {
  return (
    <div className="min-w-0 space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Skeleton className="h-28 w-full rounded-sheet" />
        <Skeleton className="h-28 w-full rounded-sheet" />
      </div>
      <ListLoadingSkeleton label="Loading Mail coverage…" />
    </div>
  );
}

function MailCoverageContent({
  vendorId,
  mailboxId,
  accountId,
  view,
  onViewChange,
}: MailCoveragePageProps) {
  const memberScope = useMemberScope();
  const query = useSuspenseQuery({
    ...purchaseImport.mailCoverage.queryOptions({}),
    refetchInterval: (current) =>
      mailCoverageRefetchInterval(current.state.data),
  });
  const overview = useQuery({
    ...observability.sourcesOverview.queryOptions({}),
    retry: false,
  });

  return (
    <div className="min-w-0 space-y-3">
      {query.error ? (
        <div className="space-y-2">
          <InlineLoadFailure error={query.error} />
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            Retry coverage
          </Button>
        </div>
      ) : null}
      <MailCoverageWorkspace
        coverage={query.data}
        mailByMember={overview.data?.data?.mailByMember}
        memberScope={memberScope}
        isFetching={query.isFetching}
        dataUpdatedAt={query.dataUpdatedAt}
        onRefresh={() => void query.refetch()}
        vendorId={vendorId}
        mailboxId={mailboxId}
        accountId={accountId}
        view={view}
        onViewChange={onViewChange}
      />
    </div>
  );
}

function MailCoverageWorkspace({
  coverage,
  mailByMember,
  memberScope,
  isFetching,
  dataUpdatedAt,
  onRefresh,
  vendorId,
  mailboxId,
  accountId,
  view,
  onViewChange,
}: {
  coverage: MailCoverage;
  mailByMember: NonNullable<SourcesOverview["data"]>["mailByMember"];
  memberScope: ReturnType<typeof useMemberScope>;
  isFetching: boolean;
  dataUpdatedAt: number;
  onRefresh: () => void;
  vendorId?: string;
  mailboxId?: string;
  accountId?: string;
  view?: MailCoverageView;
  onViewChange?: (view: MailCoverageView) => void;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [localView, setLocalView] = useState<MailCoverageView | undefined>(
    undefined,
  );
  // Responsive inspectors move between containers; the selection owner retains its draft.
  const [draft, setDraft] = useState(initialControlledMailDraft);
  const [batchDraft, setBatchDraft] = useState(initialBatchControlledMailDraft);
  const batchControl = useBatchControlledMailImport();
  const batchImportPending = batchControl.isPending;
  const [vendorSelection, setVendorSelection] = useState<RowSelectionState>({});
  const appliedDeepLinkRef = useRef<string | null>(null);

  const mailboxById = useMemo(
    () =>
      new Map(
        coverage.mailboxes.map((mailbox) => [mailbox.mailboxId, mailbox]),
      ),
    [coverage.mailboxes],
  );
  const mailboxName = useCallback(
    (id: string) => mailboxById.get(id)?.label ?? "Mailbox",
    [mailboxById],
  );

  // Visible mailboxes follow member scope, plus any explicit mailbox deep link.
  const visibleMailboxes = useMemo(
    () =>
      coverage.mailboxes.filter(
        (mailbox) =>
          memberScope.includes(mailbox.memberId) &&
          (!mailboxId || mailbox.mailboxId === mailboxId),
      ),
    [coverage.mailboxes, mailboxId, memberScope],
  );
  const visibleMailboxIds = useMemo(
    () => new Set(visibleMailboxes.map((mailbox) => mailbox.mailboxId)),
    [visibleMailboxes],
  );

  // Deep-linked row lookup spans the full dataset so a link to a row hidden
  // under Mine still opens its inspector.
  const deepLinkKey =
    vendorId || mailboxId || accountId
      ? `${vendorId ?? ""}|${mailboxId ?? ""}|${accountId ?? ""}`
      : null;

  useEffect(() => {
    if (!deepLinkKey) {
      appliedDeepLinkRef.current = null;
      return;
    }
    if (appliedDeepLinkRef.current === deepLinkKey) return;
    const match = coverage.rows.find(
      (row) =>
        (!vendorId || row.vendorId === vendorId) &&
        (!mailboxId || row.mailboxId === mailboxId) &&
        (!accountId || row.vendorAccountId === accountId),
    );
    if (match) {
      appliedDeepLinkRef.current = deepLinkKey;
      setDraft(initialControlledMailDraft());
      setSelection({ kind: "row", key: match.key });
    }
  }, [accountId, coverage.rows, deepLinkKey, mailboxId, vendorId]);

  const scopedVendorRows = useMemo(
    () =>
      coverage.rows.filter(
        (row) =>
          memberScope.includes(row.memberId) &&
          (!vendorId || row.vendorId === vendorId) &&
          (!accountId || row.vendorAccountId === accountId) &&
          (!mailboxId || row.mailboxId === mailboxId),
      ),
    [accountId, coverage.rows, mailboxId, memberScope, vendorId],
  );

  const chargeRows = useMemo<ChargeGapRow[]>(() => {
    const vendorCharges: ChargeGapRow[] = scopedVendorRows
      .filter((row) => mailCoverageRowInView(row, "charges"))
      .map((row) => ({
        kind: "vendor",
        id: `vendor:${row.key}`,
        row,
        memberId: row.memberId,
        mailboxId: row.mailboxId,
        label: row.vendorName,
        chargeCount: row.unallocatedCharges.count,
        chargeAmount: row.unallocatedCharges.amount,
        unlinkedOrderEmails: row.unlinkedOrderEmails,
      }));
    const merchantCharges: ChargeGapRow[] =
      vendorId || accountId
        ? []
        : coverage.unmatchedMerchants
            .filter((merchant) => {
              const owner = mailboxById.get(merchant.mailboxId)?.memberId;
              return (
                memberScope.includes(owner) &&
                (!mailboxId || merchant.mailboxId === mailboxId)
              );
            })
            .map((merchant) => ({
              kind: "merchant",
              id: `merchant:${merchant.mailboxId}:${merchant.key}`,
              merchant,
              memberId: mailboxById.get(merchant.mailboxId)?.memberId ?? null,
              mailboxId: merchant.mailboxId,
              label: merchant.merchant,
              chargeCount: merchant.charges,
              chargeAmount: merchant.amount,
              unlinkedOrderEmails: 0,
            }));
    return [...vendorCharges, ...merchantCharges].sort(
      (a, b) =>
        b.chargeAmount - a.chargeAmount ||
        b.chargeCount - a.chargeCount ||
        a.label.localeCompare(b.label),
    );
  }, [
    accountId,
    coverage.unmatchedMerchants,
    mailboxById,
    mailboxId,
    memberScope,
    scopedVendorRows,
    vendorId,
  ]);

  const orderMailRows = useMemo(
    () =>
      scopedVendorRows
        .filter((row) => mailCoverageRowInView(row, "order_mail"))
        .sort(compareMailCoverageRowsByUrgency),
    [scopedVendorRows],
  );

  const cantSearchRows = useMemo(
    () =>
      scopedVendorRows
        .filter((row) => mailCoverageRowInView(row, "cant_search"))
        .sort(compareMailCoverageRowsByUrgency),
    [scopedVendorRows],
  );

  const allVendorRows = useMemo(
    () => [...scopedVendorRows].sort(compareMailCoverageRowsByUrgency),
    [scopedVendorRows],
  );

  const shopOrderLeads = useMemo(
    () =>
      coverage.orderCoverageLeads.filter(
        (lead) =>
          memberScope.includes(lead.memberId) &&
          (!vendorId || lead.vendorId === vendorId) &&
          (!mailboxId ||
            visibleMailboxes.some(
              (mailbox) => mailbox.memberId === lead.memberId,
            )) &&
          (!accountId ||
            scopedVendorRows.some(
              (row) =>
                row.vendorId === lead.vendorId &&
                row.memberId === lead.memberId,
            )),
      ),
    [
      accountId,
      coverage.orderCoverageLeads,
      mailboxId,
      memberScope,
      scopedVendorRows,
      vendorId,
      visibleMailboxes,
    ],
  );

  const unknownSenders = useMemo(
    () =>
      coverage.senderCoverage
        .filter((row) => {
          if (!needsAttribution(row)) return false;
          const owner = mailboxById.get(row.mailboxId)?.memberId;
          return (
            memberScope.includes(owner) &&
            (!mailboxId || row.mailboxId === mailboxId) &&
            (visibleMailboxIds.size === 0 ||
              visibleMailboxIds.has(row.mailboxId))
          );
        })
        .sort(
          (a, b) =>
            b.sellerUnresolved - a.sellerUnresolved ||
            b.scanned - a.scanned ||
            a.sender.localeCompare(b.sender),
        ),
    [
      coverage.senderCoverage,
      mailboxById,
      mailboxId,
      memberScope,
      visibleMailboxIds,
    ],
  );

  const counts = useMemo<Record<MailCoverageView, number>>(
    () => ({
      charges: chargeRows.length,
      order_mail: orderMailRows.length,
      shop_orders: shopOrderLeads.length,
      unknown_senders: unknownSenders.length,
      cant_search: cantSearchRows.length,
      all: allVendorRows.length,
    }),
    [
      allVendorRows.length,
      cantSearchRows.length,
      chargeRows.length,
      orderMailRows.length,
      shopOrderLeads.length,
      unknownSenders.length,
    ],
  );

  const activeView = resolveActiveMailView(view ?? localView, counts);
  const activeMeta =
    MAIL_VIEWS.find((entry) => entry.key === activeView) ?? MAIL_VIEWS[0]!;

  const selectableViewRows = useMemo(
    () =>
      activeView === "order_mail"
        ? orderMailRows
        : activeView === "all"
          ? allVendorRows
          : [],
    [activeView, allVendorRows, orderMailRows],
  );

  const effectiveVendorSelection = useMemo(
    () =>
      normalizeVendorRowSelection(
        vendorSelection,
        selectableViewRows,
        mailboxById,
        { current: vendorSelection },
      ),
    [mailboxById, selectableViewRows, vendorSelection],
  );

  const selectedVendorRows = useMemo(
    () =>
      selectedDistinctVendorRows(selectableViewRows, effectiveVendorSelection),
    [effectiveVendorSelection, selectableViewRows],
  );

  const selectedVendorIds = useMemo(
    () => new Set(selectedVendorRows.map((row) => row.vendorId)),
    [selectedVendorRows],
  );

  const anchoredMailboxId = selectedVendorRows[0]?.mailboxId ?? null;
  const anchoredMailbox = anchoredMailboxId
    ? mailboxById.get(anchoredMailboxId)
    : undefined;

  useEffect(() => {
    if (!sameRowSelection(vendorSelection, effectiveVendorSelection)) {
      setVendorSelection(effectiveVendorSelection);
    }
  }, [effectiveVendorSelection, vendorSelection]);

  useEffect(() => {
    if (selection?.kind === "batch" && selectedVendorRows.length === 0) {
      setSelection(null);
    }
  }, [selectedVendorRows.length, selection?.kind]);

  const effectiveSelection = useMemo<Selection | null>(() => {
    if (!selection) return null;
    if (selection.kind === "batch") {
      if (!anchoredMailboxId || selectedVendorRows.length === 0) return null;
      return selection.mailboxId === anchoredMailboxId
        ? selection
        : { kind: "batch", mailboxId: anchoredMailboxId };
    }
    return selection;
  }, [anchoredMailboxId, selectedVendorRows.length, selection]);

  const handleVendorSelectionChange = useCallback<
    OnChangeFn<RowSelectionState>
  >(
    (updater) => {
      if (batchImportPending) return;
      setVendorSelection((previous) => {
        const currentEffective = normalizeVendorRowSelection(
          previous,
          selectableViewRows,
          mailboxById,
          { current: previous },
        );
        const currentAnchor =
          selectedDistinctVendorRows(selectableViewRows, currentEffective)[0]
            ?.mailboxId ?? null;
        const candidate = functionalUpdate(updater, currentEffective);
        return normalizeVendorRowSelection(
          candidate,
          selectableViewRows,
          mailboxById,
          {
            current: currentEffective,
            preferredMailboxId: currentAnchor,
          },
        );
      });
    },
    [batchImportPending, mailboxById, selectableViewRows],
  );

  const handleRemoveVendor = useCallback(
    (targetVendorId: MailCoverageRow["vendorId"]) => {
      if (batchImportPending) return;
      setVendorSelection((previous) => {
        const next: RowSelectionState = {};
        const byKey = new Map(selectableViewRows.map((row) => [row.key, row]));
        for (const [key, selected] of Object.entries(previous)) {
          if (!selected) continue;
          const row = byKey.get(key);
          if (row && row.vendorId !== targetVendorId) {
            next[key] = true;
          }
        }
        return next;
      });
    },
    [batchImportPending, selectableViewRows],
  );

  const handleClearVendorSelection = useCallback(() => {
    if (batchImportPending) return;
    setVendorSelection({});
    setSelection((current) => (current?.kind === "batch" ? null : current));
  }, [batchImportPending]);

  const handleOpenBatchImport = useCallback(() => {
    if (!anchoredMailboxId || selectedVendorRows.length === 0) return;
    if (
      !batchImportPending &&
      (selection?.kind !== "batch" || selection.mailboxId !== anchoredMailboxId)
    ) {
      setBatchDraft(initialBatchControlledMailDraft());
    }
    setSelection({ kind: "batch", mailboxId: anchoredMailboxId });
  }, [
    anchoredMailboxId,
    batchImportPending,
    selectedVendorRows.length,
    selection,
  ]);

  const handleViewChange = useCallback(
    (next: MailCoverageView) => {
      if (onViewChange) onViewChange(next);
      else setLocalView(next);
    },
    [onViewChange],
  );

  const openSelection = useCallback(
    (next: Selection) => {
      if (
        next.kind !== "row" ||
        selection?.kind !== "row" ||
        selection.key !== next.key
      ) {
        setDraft(initialControlledMailDraft());
      }
      setSelection(next);
    },
    [selection],
  );

  const closeInspector = useCallback(() => setSelection(null), []);

  const handleSearchShopLead = useCallback(
    (row: MailCoverageRow, lead: OrderCoverageLead) => {
      openSelection({ kind: "row", key: row.key });
      if (lead.placedDate) {
        setDraft({
          ...initialControlledMailDraft(),
          from: shiftPlainDate(lead.placedDate, -SHOP_ORDER_SEARCH_WINDOW_DAYS),
          to: shiftPlainDate(lead.placedDate, SHOP_ORDER_SEARCH_WINDOW_DAYS),
        });
      }
    },
    [openSelection],
  );

  const hiddenByMine = useMemo(() => {
    if (!effectiveSelection) return false;
    if (effectiveSelection.kind === "row") {
      const row = coverage.rows.find(
        (entry) => entry.key === effectiveSelection.key,
      );
      return Boolean(row && !memberScope.includes(row.memberId));
    }
    const owner = mailboxById.get(effectiveSelection.mailboxId)?.memberId;
    return Boolean(owner && !memberScope.includes(owner));
  }, [coverage.rows, effectiveSelection, mailboxById, memberScope]);

  const inspectorPanel = buildMailCoverageInspector({
    selection: effectiveSelection,
    coverage,
    mailboxName,
    hiddenByMine,
    onShowBothMembers: memberScope.showToggle
      ? () => memberScope.setView("both")
      : undefined,
    onSelectAddress: (address) => {
      if (effectiveSelection?.kind === "row") {
        setSelection({ ...effectiveSelection, address });
      }
    },
    onOpenUnknownSenders: () => {
      closeInspector();
      handleViewChange("unknown_senders");
    },
    onClose: closeInspector,
    draft,
    onDraftChange: setDraft,
    selectedVendorRows,
    batchDraft,
    onBatchDraftChange: setBatchDraft,
    onRemoveVendor: handleRemoveVendor,
    onClearVendorSelection: handleClearVendorSelection,
    batchControl,
  });

  const inspector = useMemo(
    () => ({
      title: inspectorPanel.title,
      content: inspectorPanel.content,
      onClose: closeInspector,
    }),
    [closeInspector, inspectorPanel.content, inspectorPanel.title],
  );

  const currentChargeRowId =
    effectiveSelection?.kind === "row"
      ? `vendor:${effectiveSelection.key}`
      : effectiveSelection?.kind === "merchant"
        ? `merchant:${effectiveSelection.mailboxId}:${effectiveSelection.merchantKey}`
        : undefined;

  const currentSenderRowId =
    effectiveSelection?.kind === "sender"
      ? `${effectiveSelection.mailboxId}/${effectiveSelection.sender}`
      : undefined;

  const vendorBatchSelection = useMemo(
    () =>
      activeView === "order_mail" || activeView === "all"
        ? {
            rowSelection: effectiveVendorSelection,
            onRowSelectionChange: handleVendorSelectionChange,
            anchoredMailbox,
            selectedVendorRows,
            selectedVendorIds,
            selectionLocked: batchImportPending,
            showBulkBar: effectiveSelection?.kind !== "batch",
            onOpenBatchImport: handleOpenBatchImport,
            onClearSelection: handleClearVendorSelection,
          }
        : undefined,
    [
      activeView,
      anchoredMailbox,
      batchImportPending,
      effectiveSelection?.kind,
      effectiveVendorSelection,
      handleClearVendorSelection,
      handleOpenBatchImport,
      handleVendorSelectionChange,
      selectedVendorIds,
      selectedVendorRows,
    ],
  );

  return (
    <div className="min-w-0 space-y-3">
      <MailboxHealthCards
        coverage={coverage}
        mailboxes={visibleMailboxes}
        members={memberScope.members}
        mailByMember={mailByMember}
      />
      <HouseholdMailControls
        isFetching={isFetching}
        dataUpdatedAt={dataUpdatedAt}
        onRefresh={onRefresh}
      />

      {vendorId || mailboxId || accountId ? (
        <Description size="xs">
          Showing linked record context.{" "}
          <Link
            to="/system/background"
            search={{ view: "mail" }}
            className="text-link underline underline-offset-2"
          >
            Show all Vendors and mailboxes
          </Link>
        </Description>
      ) : null}

      <Tabs
        value={activeView}
        onValueChange={(value) => {
          const next = MAIL_VIEWS.find((entry) => entry.key === value)?.key;
          if (next) handleViewChange(next);
        }}
      >
        <TabsList aria-label="Mail coverage views">
          {MAIL_VIEWS.map((entry) => (
            <TabsTrigger
              key={entry.key}
              value={entry.key}
              count={counts[entry.key]}
            >
              {entry.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <Description size="xs">{activeMeta.description}</Description>

        <TabsContent value={activeView} keepMounted>
          {activeView === "charges" ? (
            <ChargesTable
              key={memberScope.isBoth ? "charges-both" : "charges-mine"}
              rows={chargeRows}
              isBoth={memberScope.isBoth}
              members={memberScope.members}
              mailboxById={mailboxById}
              currentRowId={currentChargeRowId}
              onSelectRow={(row) =>
                row.kind === "vendor"
                  ? openSelection({ kind: "row", key: row.row.key })
                  : openSelection({
                      kind: "merchant",
                      mailboxId: row.mailboxId,
                      merchantKey: row.merchant.key,
                    })
              }
              inspector={inspector}
              emptyTitle={activeMeta.emptyTitle}
              emptyDescription={activeMeta.emptyDescription}
            />
          ) : activeView === "shop_orders" ? (
            <ShopOrdersTable
              key={memberScope.isBoth ? "shop-both" : "shop-mine"}
              leads={shopOrderLeads}
              allRows={coverage.rows}
              isBoth={memberScope.isBoth}
              members={memberScope.members}
              mailboxById={mailboxById}
              onSearchLead={handleSearchShopLead}
              inspector={inspector}
              emptyTitle={activeMeta.emptyTitle}
              emptyDescription={activeMeta.emptyDescription}
            />
          ) : activeView === "unknown_senders" ? (
            <UnknownSendersTable
              key={memberScope.isBoth ? "senders-both" : "senders-mine"}
              senders={unknownSenders}
              isBoth={memberScope.isBoth}
              members={memberScope.members}
              mailboxById={mailboxById}
              currentRowId={currentSenderRowId}
              onSelectSender={(row) =>
                openSelection({
                  kind: "sender",
                  mailboxId: row.mailboxId,
                  sender: row.sender,
                })
              }
              inspector={inspector}
              emptyTitle={activeMeta.emptyTitle}
              emptyDescription={activeMeta.emptyDescription}
            />
          ) : (
            <VendorCoverageTable
              key={`${activeView}-${memberScope.isBoth ? "both" : "mine"}`}
              view={activeView}
              rows={
                activeView === "order_mail"
                  ? orderMailRows
                  : activeView === "cant_search"
                    ? cantSearchRows
                    : allVendorRows
              }
              isBoth={memberScope.isBoth}
              members={memberScope.members}
              mailboxById={mailboxById}
              currentRowId={
                effectiveSelection?.kind === "row"
                  ? effectiveSelection.key
                  : undefined
              }
              onSelectRow={(row) =>
                openSelection({ kind: "row", key: row.key })
              }
              batchSelection={vendorBatchSelection}
              inspector={inspector}
              emptyTitle={activeMeta.emptyTitle}
              emptyDescription={activeMeta.emptyDescription}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
