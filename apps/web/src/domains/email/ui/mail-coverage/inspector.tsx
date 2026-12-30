import type {
  MailCoverage,
  MailCoverageRow,
} from "@cubby/schemas/mail-coverage";
import {
  mailCoverageLabel,
  mailCoverageStatePresentation,
  senderAttribution as senderAttributionSchema,
} from "@cubby/schemas/mail-coverage";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useState, type ReactNode } from "react";

import { SenderAttributionDetails } from "~/domains/email/ui/sender-attribution";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Facts } from "~/ui/domain/facts";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { SidePanel } from "~/ui/surfaces/side-panel";

import { CoverageCountLink, QueueCell, StateGlyph } from "./cells";
import { ControlledMailImport } from "./controlled-import";
import {
  accountLabel,
  coverageVendors,
  formatChargeCurrency,
  needsAttribution,
  type ControlledMailDraft,
  type MailCoverageMailbox,
  type MailCoverageMerchantRow,
  type MailCoverageSenderRow,
  type Selection,
} from "./types";

function CoverageDetails({
  label,
  facts,
  open,
}: {
  label: string;
  open?: boolean;
  facts: readonly (readonly [string, ReactNode])[];
}) {
  return (
    <Disclosure summary={label} defaultOpen={open} className="text-xs">
      <Facts
        layout="list"
        className="pt-2"
        facts={facts.map(([name, value]) => ({ label: name, value }))}
      />
    </Disclosure>
  );
}

const searchGapFix = {
  attribute_sender:
    "Match its order sender under Unknown senders, or add its own website.",
  add_identity: "Add its own website or an order sender to the Vendor.",
  add_sender: "Add a verified order sender to the Vendor.",
} satisfies Record<NonNullable<MailCoverageRow["searchGap"]>["fix"], string>;

function SenderCoverageDetails({
  sender,
  mailboxName,
  unresolvedEmails,
  onSaved,
  vendors,
}: {
  sender: MailCoverageSenderRow;
  mailboxName: (id: string) => string;
  unresolvedEmails: MailCoverage["unresolvedEmails"];
  onSaved: () => void;
  vendors: MailCoverage["senderAttributions"][number]["vendors"];
}) {
  const senderEmails = unresolvedEmails.filter(
    (email) =>
      email.mailboxId === sender.mailboxId && email.sender === sender.sender,
  );
  return (
    <div className="space-y-4">
      <SenderAttributionDetails
        attribution={sender.attribution}
        vendors={vendors}
        onSaved={onSaved}
      />
      <CoverageDetails
        label="Sender details"
        open
        facts={[
          ["Sender", sender.sender],
          ["Mailbox", mailboxName(sender.mailboxId)],
          ["Historical search", sender.query],
          ["Search status", mailCoverageLabel(sender.state)],
          [
            "Completed",
            sender.completedAt ? (
              <DateDisplay key="completed" timestamp={sender.completedAt} />
            ) : (
              "Not recorded"
            ),
          ],
          ["Local Emails", formatCount(sender.scanned)],
          ["Classified", formatCount(sender.classified)],
          ["Content saved", formatCount(sender.retained)],
          ["Related", formatCount(sender.related)],
          ["Imported Emails", formatCount(sender.imported)],
          ["Linked Emails", formatCount(sender.linkedEmails)],
          ["Purchases", formatCount(sender.linkedPurchases)],
          ["Seller unresolved", formatCount(sender.sellerUnresolved)],
          [
            "Search Run",
            sender.runId ? (
              <EntityRefLink key="run" entity="run" id={sender.runId} />
            ) : (
              "—"
            ),
          ],
        ]}
      />
      {senderEmails.length > 0 ? (
        <section className="space-y-2" aria-label="Sample emails from sender">
          <h3 className="text-sm font-semibold">
            Recent emails without a Vendor{" "}
            <span className="font-mono text-muted-foreground tabular-nums">
              {formatCount(senderEmails.length)}
            </span>
          </h3>
          <ul className="space-y-1 text-xs">
            {senderEmails.map((email) => (
              <li key={email.id} className="flex flex-wrap items-center gap-2">
                <EntityRefLink
                  entity="email"
                  id={email.id}
                  name={email.subject?.trim() || email.sender || undefined}
                />
                {email.receivedAt ? (
                  <DateDisplay timestamp={email.receivedAt} />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function SendersInspector({
  coverage,
  mailboxId,
  mailboxName,
}: {
  coverage: MailCoverage;
  mailboxId: string;
  mailboxName: (id: string) => string;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const senders = coverage.senderCoverage.filter(
    (row) => row.mailboxId === mailboxId && needsAttribution(row),
  );
  const emails = coverage.unresolvedEmails.filter(
    (row) => row.mailboxId === mailboxId,
  );
  const total =
    coverage.discovery.find((row) => row.mailboxId === mailboxId)
      ?.sellerUnresolved ?? 0;
  const sender = senders.find((row) => row.sender === selected);
  if (sender) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={() => setSelected(null)}>
          All senders
        </Button>
        <SenderCoverageDetails
          vendors={coverageVendors(coverage)}
          key={sender.sender}
          sender={sender}
          mailboxName={mailboxName}
          unresolvedEmails={coverage.unresolvedEmails}
          onSaved={() => setSelected(null)}
        />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <section className="space-y-2" aria-label="Senders needing attribution">
        <h3 className="text-sm font-semibold">
          Senders needing attribution{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(senders.length)}
          </span>
        </h3>
        {senders.length ? (
          <ul className="space-y-1 text-xs">
            {senders.map((row) => (
              <li
                key={row.sender}
                className="flex flex-wrap items-center gap-2"
              >
                <Button
                  variant="link"
                  size="sm"
                  className="px-0"
                  onClick={() => setSelected(row.sender)}
                >
                  {row.sender}
                </Button>
                <Badge variant="outline">
                  {mailCoverageLabel(row.attribution.state)}
                </Badge>
                <span className="font-mono text-muted-foreground tabular-nums">
                  {countLabel(row.sellerUnresolved, "Email", {
                    formatted: true,
                  })}{" "}
                  unresolved
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <StatusText>No sender in this mailbox needs attribution.</StatusText>
        )}
      </section>
      <section className="space-y-2" aria-label="Emails with no seller">
        <h3 className="text-sm font-semibold">
          Emails with no seller{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(total)}
          </span>
        </h3>
        <Description size="xs">
          Showing {formatCount(emails.length)} of {formatCount(total)}.
        </Description>
        <ul className="space-y-1 text-xs">
          {emails.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-2">
              <EntityRefLink
                entity="email"
                id={row.id}
                name={row.subject?.trim() || row.sender || undefined}
              />
              <span className="text-muted-foreground">{row.sender}</span>
              {row.receivedAt ? (
                <DateDisplay timestamp={row.receivedAt} />
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function MerchantInspector({
  merchant,
}: {
  merchant: MailCoverageMerchantRow;
}) {
  return (
    <section className="space-y-3" aria-label="Merchant without a Vendor">
      <Description size="xs">
        Card charges with no linked Purchase whose merchant matches no single
        Vendor. Add this merchant as a Vendor alias to connect its charges.
      </Description>
      <Facts
        layout="list"
        facts={[
          { label: "Merchant", value: merchant.merchant },
          {
            label: "Charges without an order",
            value: (
              <span className="font-mono tabular-nums">
                {countLabel(merchant.charges, "charge", { formatted: true })} ·{" "}
                {formatChargeCurrency(merchant.amount)}
              </span>
            ),
          },
          {
            label: "Mail search",
            value: (
              <span className="inline-flex items-center gap-2">
                <Badge variant="outline">
                  {mailCoverageLabel(merchant.state)}
                </Badge>
                {merchant.completedAt ? (
                  <DateDisplay timestamp={merchant.completedAt} />
                ) : null}
                {merchant.runId ? (
                  <EntityRefLink entity="run" id={merchant.runId} />
                ) : null}
              </span>
            ),
          },
        ]}
      />
      <section className="space-y-2" aria-label="Possible Vendors">
        <h3 className="text-sm font-semibold">Possible Vendors</h3>
        {merchant.candidates.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {merchant.candidates.map((candidate) => (
              <EntityRefLink
                key={candidate.id}
                entity="vendor"
                id={candidate.id}
                name={candidate.name}
              />
            ))}
          </div>
        ) : (
          <StatusText tone="muted">
            No matching Vendor candidate yet. Create a Vendor or add “
            {merchant.merchant}” as an alias on an existing Vendor.
          </StatusText>
        )}
      </section>
    </section>
  );
}

function CellInspector({
  row,
  mailbox,
  coverage,
  address,
  onAddress,
  onOpenUnknownSenders,
  onSaved,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
  mailbox: MailCoverageMailbox;
  coverage: MailCoverage;
  address?: string;
  onAddress: (address: string) => void;
  onOpenUnknownSenders: () => void;
  onSaved: () => void;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
}) {
  if (address) {
    return (
      <SenderAttributionDetails
        vendors={coverageVendors(coverage)}
        key={address}
        attribution={
          coverage.senderAttributions.find(
            (entry) => entry.sender === address,
          ) ??
          senderAttributionSchema.parse({
            sender: address,
            state: "unmapped",
            origin: null,
            vendorId: null,
            vendors: [],
            evidenceCount: 0,
            evidence: [],
          })
        }
        onSaved={onSaved}
      />
    );
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StateGlyph state={row.state} />
        <span>{mailCoverageStatePresentation[row.state].label}</span>
        <QueueCell row={row} />
      </div>
      {row.searchGap ? (
        <section className="space-y-2 text-sm" aria-label="Why it can't search">
          <p>{row.searchGap.problem}.</p>
          <p className="text-muted-foreground">
            {searchGapFix[row.searchGap.fix]}
          </p>
          {row.searchGap.fix === "attribute_sender" ? (
            <Button variant="outline" size="sm" onClick={onOpenUnknownSenders}>
              Open Unknown senders
            </Button>
          ) : (
            <p className="flex flex-wrap items-center gap-1">
              Edit{" "}
              <EntityRefLink
                entity="vendor"
                id={row.vendorId}
                name={row.vendorName}
              />
            </p>
          )}
        </section>
      ) : null}
      <CoverageDetails
        label="Mail and orders"
        open
        facts={[
          [
            "Account",
            row.vendorAccountId ? (
              <EntityRefLink
                key="account"
                entity="vendorAccount"
                id={row.vendorAccountId}
                name={accountLabel(row)}
              />
            ) : (
              "None"
            ),
          ],
          [
            "Known Emails",
            <CoverageCountLink key="known" row={row} stage="known">
              {formatCount(row.scanned)}
            </CoverageCountLink>,
          ],
          [
            "Classified",
            <CoverageCountLink key="classified" row={row} stage="classified">
              {formatCount(row.classified)}
            </CoverageCountLink>,
          ],
          [
            "Content saved",
            <CoverageCountLink key="retained" row={row} stage="retained">
              {formatCount(row.retained)}
            </CoverageCountLink>,
          ],
          [
            "Linked Emails",
            <CoverageCountLink key="linked" row={row} stage="linked">
              {formatCount(row.linkedEmails)}
            </CoverageCountLink>,
          ],
          ["Order Emails with no order", formatCount(row.unlinkedOrderEmails)],
          [
            "Orders",
            row.linkedPurchaseIds.length ? (
              <span key="orders" className="flex flex-wrap gap-x-2">
                {row.linkedPurchaseIds.map((id) => (
                  <EntityRefLink key={id} entity="purchase" id={id} />
                ))}
              </span>
            ) : (
              "None linked"
            ),
          ],
          [
            "Charges without an order",
            row.unallocatedCharges.count
              ? `${countLabel(row.unallocatedCharges.count, "charge", { formatted: true })} · ${formatChargeCurrency(row.unallocatedCharges.amount)}`
              : "None",
          ],
          [
            "Last searched",
            row.lastSearchedAt ? (
              <DateDisplay key="searched" timestamp={row.lastSearchedAt} />
            ) : (
              "Not recorded"
            ),
          ],
        ]}
      />
      <section className="space-y-2" aria-label="Searches">
        <h3 className="text-sm font-semibold">
          Searches{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(row.searchesCompleted)}/
            {formatCount(row.searchesTotal)}
          </span>
        </h3>
        {row.searches.length ? (
          <ul className="space-y-2 text-xs">
            {row.searches.map((search) => (
              <li
                key={search.query}
                className="flex flex-wrap items-center gap-2"
              >
                <code className="break-all">{search.query}</code>
                <Badge
                  variant={
                    search.state === "complete"
                      ? "positive"
                      : search.state === "in_progress"
                        ? "warning"
                        : "secondary"
                  }
                >
                  {mailCoverageLabel(search.state)}
                </Badge>
                {search.queuePosition !== null ? (
                  <span>Queue #{formatCount(search.queuePosition)}</span>
                ) : null}
                {search.completedAt ? (
                  <DateDisplay timestamp={search.completedAt} />
                ) : null}
                {search.runId ? (
                  <EntityRefLink entity="run" id={search.runId} />
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <StatusText>
            No search until the Vendor has its own website or order sender.
          </StatusText>
        )}
        <p className="text-xs break-words">
          Domains: {row.domains.join(", ") || "None"}
        </p>
        <div className="flex flex-wrap gap-1">
          {row.senderAddresses.map((entry) => (
            <Button
              key={entry}
              size="sm"
              variant="outline"
              onClick={() => onAddress(entry)}
            >
              {entry}
            </Button>
          ))}
        </div>
      </section>
      <ControlledMailImport
        key={row.key}
        row={row}
        mailbox={mailbox}
        draft={draft}
        onDraftChange={onDraftChange}
      />
    </>
  );
}

export function buildMailCoverageInspector({
  selection,
  coverage,
  mailboxName,
  hiddenByMine,
  onShowBothMembers,
  onSelectAddress,
  onOpenUnknownSenders,
  onClose,
  draft,
  onDraftChange,
}: {
  selection: Selection | null;
  coverage: MailCoverage;
  mailboxName: (id: string) => string;
  hiddenByMine: boolean;
  onShowBothMembers?: () => void;
  onSelectAddress: (address: string) => void;
  onOpenUnknownSenders: () => void;
  onClose: () => void;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
}): { title: string; content: ReactNode } {
  if (!selection) return { title: "Mail coverage", content: null };

  const selectedRow =
    selection.kind === "row"
      ? coverage.rows.find((row) => row.key === selection.key)
      : undefined;
  const selectedSender =
    selection.kind === "sender"
      ? coverage.senderCoverage.find(
          (row) =>
            row.mailboxId === selection.mailboxId &&
            row.sender === selection.sender,
        )
      : undefined;
  const selectedMerchant =
    selection.kind === "merchant"
      ? coverage.unmatchedMerchants.find(
          (row) =>
            row.mailboxId === selection.mailboxId &&
            row.key === selection.merchantKey,
        )
      : undefined;
  const mailboxId =
    selection.kind === "row" ? selectedRow?.mailboxId : selection.mailboxId;
  const selectedMailbox = mailboxId
    ? coverage.mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)
    : undefined;

  const title =
    selection.kind === "senders"
      ? "Unknown senders"
      : selection.kind === "sender"
        ? (selectedSender?.sender ?? selection.sender)
        : selection.kind === "merchant"
          ? (selectedMerchant?.merchant ?? "Merchant without a Vendor")
          : (selection.address ?? selectedRow?.vendorName ?? "Mail coverage");

  const hasBody =
    (selection.kind === "row" && selectedRow && selectedMailbox) ||
    (selection.kind === "sender" && selectedSender) ||
    selection.kind === "senders" ||
    (selection.kind === "merchant" && selectedMerchant);

  if (!hasBody) return { title, content: null };

  return {
    title,
    content: (
      <SidePanel
        label="Mail coverage inspector"
        title={title}
        eyebrow={selectedMailbox?.label}
        onClose={onClose}
        closeLabel="Close inspector"
      >
        <div className="space-y-4 p-4">
          {hiddenByMine && selectedMailbox ? (
            <Panel tone="muted" className="space-y-2 text-xs">
              <p>
                This linked record belongs to{" "}
                <span className="font-medium">
                  {selectedMailbox.memberName}
                </span>{" "}
                and is hidden under Mine.
              </p>
              {onShowBothMembers ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onShowBothMembers}
                >
                  Show both members
                </Button>
              ) : null}
            </Panel>
          ) : null}

          {selection.kind === "senders" ? (
            <SendersInspector
              key={selection.mailboxId}
              coverage={coverage}
              mailboxId={selection.mailboxId}
              mailboxName={mailboxName}
            />
          ) : selection.kind === "sender" && selectedSender ? (
            <SenderCoverageDetails
              key={`${selectedSender.mailboxId}/${selectedSender.sender}`}
              vendors={coverageVendors(coverage)}
              sender={selectedSender}
              mailboxName={mailboxName}
              unresolvedEmails={coverage.unresolvedEmails}
              onSaved={onClose}
            />
          ) : selection.kind === "merchant" && selectedMerchant ? (
            <MerchantInspector
              key={`${selectedMerchant.mailboxId}/${selectedMerchant.key}`}
              merchant={selectedMerchant}
            />
          ) : selection.kind === "row" && selectedRow && selectedMailbox ? (
            <CellInspector
              row={selectedRow}
              mailbox={selectedMailbox}
              coverage={coverage}
              address={selection.address}
              onAddress={onSelectAddress}
              onOpenUnknownSenders={onOpenUnknownSenders}
              onSaved={onClose}
              draft={draft}
              onDraftChange={onDraftChange}
            />
          ) : null}
        </div>
      </SidePanel>
    ),
  };
}
