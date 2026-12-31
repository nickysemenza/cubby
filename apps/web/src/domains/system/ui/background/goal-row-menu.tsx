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
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { Link } from "@tanstack/react-router";
import type * as React from "react";
import { useState } from "react";

import { ControlledReconciliationDialog } from "~/domains/browser-companion/ui/chrome-actions";
import { ImportMailHistoryDialog } from "~/domains/email/ui/import-mail-history";
import { EmailImportIcon } from "~/ui/icons/email-import.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
import { EvidenceIcon } from "~/ui/icons/evidence.gen";
import { FinancialTransactionIcon } from "~/ui/icons/financial-transaction.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { RepairIcon } from "~/ui/icons/repair.gen";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "~/ui/primitives/dropdown-menu";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";

type RowDialogKind = "fill_gaps" | "import_mail_history";

/** The emails filter that lists exactly the open emails an Import order email row counts. */
export function importEmailsSearch(vendorAccountId: VendorAccountShortcode) {
  return {
    importAccountId: vendorAccountId,
  };
}

/** The transactions filter that lists exactly the charges a merchant row counts. */
export function chargesSearch(account: BackgroundGoalAccount) {
  if (account.measures?.kind !== "charges") return null;
  const { merchant } = account.measures;
  return {
    unmatchedPurchaseCharge: "true",
    merchantExact: merchant
      ? joinFilterList([encodeFilterLiteral(merchant)])
      : FILTER_NONE,
    accountOwner: account.memberShortcode ?? FILTER_NONE,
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
      return account?.measures?.kind === "charges";
    default:
      return false;
  }
}

function OpenRecordItem({
  id,
  label,
}: {
  id: VendorAccountShortcode | VendorShortcode;
  label: string;
}) {
  return (
    <DropdownMenuItem
      render={<Link to="/$shortcode" params={{ shortcode: id }} />}
    >
      <OpenIcon aria-hidden />
      {label}
    </DropdownMenuItem>
  );
}

function GoalRowMenuItems({
  goal,
  account,
  onOpenDialog,
}: {
  goal: BackgroundGoalEntry;
  account: BackgroundGoalAccount | null;
  onOpenDialog: (dialog: RowDialogKind) => void;
}) {
  const vendorAccountId = account?.vendorAccountId;
  switch (goal.id) {
    case "sort_retained_mail":
      return (
        <DropdownMenuItem
          render={<Link to="/system/background" search={{ view: "mail" }} />}
        >
          <EvidenceIcon aria-hidden />
          Order coverage
        </DropdownMenuItem>
      );

    case "import_order_email":
      if (!vendorAccountId) return null;
      return (
        <>
          <DropdownMenuItem
            render={
              <Link to="/emails" search={importEmailsSearch(vendorAccountId)} />
            }
          >
            <EmailIcon aria-hidden />
            View emails
          </DropdownMenuItem>
          <DropdownMenuItem
            render={
              <Link
                to="/system/background"
                search={{ view: "mail", account: vendorAccountId }}
              />
            }
          >
            <EvidenceIcon aria-hidden />
            Order coverage
          </DropdownMenuItem>
          <OpenRecordItem id={vendorAccountId} label="Open account" />
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onOpenDialog("import_mail_history")}>
            <EmailImportIcon aria-hidden />
            Import mail history
          </DropdownMenuItem>
        </>
      );

    case "itemize_purchases":
      if (!vendorAccountId) return null;
      return (
        <>
          <DropdownMenuItem onClick={() => onOpenDialog("fill_gaps")}>
            <RepairIcon aria-hidden />
            Fill gaps
          </DropdownMenuItem>
          <OpenRecordItem id={vendorAccountId} label="Open account" />
        </>
      );

    case "match_payments": {
      const search = account && chargesSearch(account);
      if (!search) return null;
      return (
        <>
          <DropdownMenuItem
            render={<Link to="/financial-transactions" search={search} />}
          >
            <FinancialTransactionIcon aria-hidden />
            View charges
          </DropdownMenuItem>
          {account.vendorId ? (
            <OpenRecordItem id={account.vendorId} label="Open vendor" />
          ) : null}
        </>
      );
    }

    case "research_products":
      return vendorAccountId ? (
        <OpenRecordItem id={vendorAccountId} label="Open account" />
      ) : null;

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
