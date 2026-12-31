import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalSource,
} from "@cubby/schemas/background-overview";
import {
  encodeFilterLiteral,
  FILTER_NONE,
  joinFilterList,
} from "@cubby/schemas/filter-sentinel-fields";
import type {
  LedgerPartyShortcode,
  VendorAccountShortcode,
} from "@cubby/schemas/identifiers";
import { Link } from "@tanstack/react-router";
import type * as React from "react";
import { useState } from "react";

import { ControlledReconciliationDialog } from "~/domains/browser-companion/ui/chrome-actions";
import { ImportMailHistoryDialog } from "~/domains/email/ui/import-mail-history";
import { useHouseholdMembers } from "~/domains/ledger-party/ui/member-scope";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "~/ui/primitives/dropdown-menu";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";

type RowDialogKind = "fill_gaps" | "import_mail_history";

function buildChargesSearch(account: BackgroundGoalAccount) {
  const rawMerchant =
    account.measures?.kind === "charges"
      ? account.measures.merchant
      : account.label === "Unknown merchant"
        ? null
        : account.label;
  const trimmedMerchant = rawMerchant?.trim() || null;
  const merchantExact = trimmedMerchant
    ? joinFilterList([encodeFilterLiteral(trimmedMerchant)])
    : FILTER_NONE;
  const accountOwner = account.memberShortcode ?? FILTER_NONE;
  return {
    unmatchedPurchaseCharge: "true",
    merchantExact,
    accountOwner,
  };
}

function hasPotentialMenuItems(
  goal: BackgroundGoalEntry,
  account: BackgroundGoalAccount | null,
): boolean {
  switch (goal.id) {
    case "sort_retained_mail":
      return true;
    case "import_order_email":
    case "itemize_purchases":
    case "research_products":
      return Boolean(account?.vendorAccountId);
    case "match_payments":
      return account !== null;
    default:
      return false;
  }
}

function OwnerGatedMenuItems({
  goalId,
  vendorAccountId,
  ownerShortcode,
  onOpenDialog,
}: {
  goalId: "import_order_email" | "itemize_purchases";
  vendorAccountId: VendorAccountShortcode;
  ownerShortcode: LedgerPartyShortcode | null;
  onOpenDialog: (dialog: RowDialogKind) => void;
}) {
  const { selfMember } = useHouseholdMembers();
  const viewerOwnsAccount = Boolean(
    ownerShortcode && selfMember && selfMember.shortcode === ownerShortcode,
  );

  if (goalId === "import_order_email") {
    return (
      <>
        {viewerOwnsAccount ? (
          <DropdownMenuItem
            render={
              <Link
                to="/emails"
                search={{
                  vendorAccountId,
                  classification: "related",
                  linked: "false",
                }}
              />
            }
          >
            View emails
          </DropdownMenuItem>
        ) : null}
        {viewerOwnsAccount ? (
          <DropdownMenuItem
            render={
              <Link
                to="/system/background"
                search={{ view: "mail", account: vendorAccountId }}
              />
            }
          >
            Order coverage
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          render={
            <Link to="/$shortcode" params={{ shortcode: vendorAccountId }} />
          }
        >
          Open account
        </DropdownMenuItem>
        {viewerOwnsAccount ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => onOpenDialog("import_mail_history")}
            >
              Import mail history
            </DropdownMenuItem>
          </>
        ) : null}
      </>
    );
  }

  return (
    <>
      {viewerOwnsAccount ? (
        <DropdownMenuItem onClick={() => onOpenDialog("fill_gaps")}>
          Fill gaps
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        render={
          <Link to="/$shortcode" params={{ shortcode: vendorAccountId }} />
        }
      >
        Open account
      </DropdownMenuItem>
    </>
  );
}

function GoalRowMenuItems({
  goal,
  source,
  account,
  onOpenDialog,
}: {
  goal: BackgroundGoalEntry;
  source: BackgroundGoalSource;
  account: BackgroundGoalAccount | null;
  onOpenDialog: (dialog: RowDialogKind) => void;
}) {
  switch (goal.id) {
    case "sort_retained_mail":
      return (
        <DropdownMenuItem
          render={<Link to="/system/background" search={{ view: "mail" }} />}
        >
          Order coverage
        </DropdownMenuItem>
      );

    case "import_order_email":
    case "itemize_purchases": {
      const vendorAccountId = account?.vendorAccountId;
      if (!vendorAccountId) return null;
      return (
        <OwnerGatedMenuItems
          goalId={goal.id}
          vendorAccountId={vendorAccountId}
          ownerShortcode={account.memberShortcode ?? source.memberShortcode}
          onOpenDialog={onOpenDialog}
        />
      );
    }

    case "match_payments": {
      if (!account) return null;
      return (
        <>
          <DropdownMenuItem
            render={
              <Link
                to="/financial-transactions"
                search={buildChargesSearch(account)}
              />
            }
          >
            View charges
          </DropdownMenuItem>
          {account.vendorId ? (
            <DropdownMenuItem
              render={
                <Link
                  to="/$shortcode"
                  params={{ shortcode: account.vendorId }}
                />
              }
            >
              Open vendor
            </DropdownMenuItem>
          ) : null}
        </>
      );
    }

    case "research_products": {
      const vendorAccountId = account?.vendorAccountId;
      if (!vendorAccountId) return null;
      return (
        <DropdownMenuItem
          render={
            <Link to="/$shortcode" params={{ shortcode: vendorAccountId }} />
          }
        >
          Open account
        </DropdownMenuItem>
      );
    }

    default:
      return null;
  }
}

export function GoalRowMenu(props: {
  goal: BackgroundGoalEntry;
  source: BackgroundGoalSource;
  account: BackgroundGoalAccount | null;
}): React.ReactNode {
  const { goal, source, account } = props;
  const [openDialog, setOpenDialog] = useState<RowDialogKind | null>(null);

  if (!hasPotentialMenuItems(goal, account)) return null;

  const rowName = account?.label ?? source.label;
  const vendorAccountId = account?.vendorAccountId ?? null;

  return (
    <div
      role="presentation"
      className="inline-flex items-center"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <LazyMoreMenu
        aria-label={`Actions for ${rowName}`}
        size="icon-xs"
        mobileSize="touch"
        stopPropagation
        items={() => (
          <GoalRowMenuItems
            goal={goal}
            source={source}
            account={account}
            onOpenDialog={setOpenDialog}
          />
        )}
      />
      {openDialog === "fill_gaps" && vendorAccountId ? (
        <ControlledReconciliationDialog
          target={{ vendorAccountShortcode: vendorAccountId, mode: "repair" }}
          open
          onOpenChange={(next) => {
            if (!next) setOpenDialog(null);
          }}
        />
      ) : null}
      {openDialog === "import_mail_history" && vendorAccountId ? (
        <ImportMailHistoryDialog
          scope={{ vendorAccountId }}
          open
          onOpenChange={(next) => {
            if (!next) setOpenDialog(null);
          }}
        />
      ) : null}
    </div>
  );
}
