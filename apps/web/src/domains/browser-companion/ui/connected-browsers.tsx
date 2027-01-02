import type { BrowserCompanionGrantSummary } from "@cubby/schemas/browser-companion";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { ChromeBridgeStatus } from "@cubby/schemas/values/browser-bridge";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { browserCompanion } from "~/integrations/tanstack-query/generated/domains/browserCompanion.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  grantMissingAllSitesAccess,
  hasAllSitesAccess,
  isRecentlyActiveGrant,
} from "./browser-companion-data";
import { useChromeBridgeStatus } from "./chrome-bridge";

const DEFAULT_DEVICE_LABEL = "Chrome";
const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/nickysemenza/cubby/main/apps/chrome/updater/install.sh | bash";

export function useWhen() {
  const now = useDisplayNow();
  return (iso: string) =>
    now === undefined
      ? formatInstant(iso, "monthDayTime")
      : formatRelative(iso, now);
}

/**
 * Status of Cubby Capture in this Chrome browser, or the one-time macOS
 * install command when the extension is not installed yet. Authentication is
 * automatic via your Cubby Chrome session — no pairing or connection codes.
 */
export function BrowserInstallHint({ compact = false }: { compact?: boolean }) {
  const { status } = useChromeBridgeStatus();
  return <BrowserInstallDetails compact={compact} status={status} />;
}

export function BrowserInstallDetails({
  compact = false,
  status,
}: {
  compact?: boolean;
  status: ChromeBridgeStatus | null;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
    },
    [],
  );

  if (status?.installed) {
    return (
      <Description size="xs">
        {status.connected ? (
          <>
            This Chrome is syncing automatically as{" "}
            <strong>{status.deviceLabel ?? DEFAULT_DEVICE_LABEL}</strong> (v
            {status.version}).
          </>
        ) : (
          <>
            Cubby Capture v{status.version} detected — sign in to Cubby in this
            Chrome profile to sync automatically.
          </>
        )}
      </Description>
    );
  }

  const instructions = (
    <Stack
      gap="xs"
      className="rounded-well border border-border bg-well p-3 text-xs"
    >
      <p className="font-medium text-foreground">
        Install Cubby Capture on macOS
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>
          Run once in Terminal:{" "}
          <code className="font-mono break-all select-all">
            {INSTALL_COMMAND}
          </code>
        </li>
        <li>
          Load the revealed folder in <code>chrome://extensions</code>{" "}
          (Developer mode → Load unpacked).
        </li>
        <li>
          Sign in to Cubby in Chrome — the extension syncs automatically using
          your session and updates itself in the background.
        </li>
      </ol>
      <Row gap="sm">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            void copyTextWithToast(
              INSTALL_COMMAND,
              "Setup command copied",
            ).then((ok) => {
              if (!ok) return;
              setCopied(true);
              if (resetTimerRef.current !== null) {
                clearTimeout(resetTimerRef.current);
              }
              resetTimerRef.current = setTimeout(() => setCopied(false), 2_000);
            });
          }}
        >
          {copied ? "Copied command" : "Copy setup command"}
        </Button>
      </Row>
    </Stack>
  );

  if (compact) {
    return (
      <Disclosure summary="Install Cubby Capture on macOS" keepFolded>
        <div className="mt-2">{instructions}</div>
      </Disclosure>
    );
  }

  return instructions;
}

function grantActivity(
  grant: BrowserCompanionGrantSummary,
  when: (iso: string) => string,
) {
  const parts: string[] = [];
  if (grant.extensionVersion) parts.push(`v${grant.extensionVersion}`);
  parts.push(
    grant.lastSeenAt ? `seen ${when(grant.lastSeenAt)}` : "not synced yet",
    grant.captureCount === 0
      ? "no captures yet"
      : `${grant.captureCount} ${grant.captureCount === 1 ? "capture" : "captures"}${grant.lastCaptureAt ? `, last ${when(grant.lastCaptureAt)}` : ""}`,
  );
  return parts.join(" · ");
}

function GrantRow({
  grant,
  isCurrent,
  onRevoke,
  revoking,
}: {
  grant: BrowserCompanionGrantSummary;
  isCurrent: boolean;
  onRevoke: (grantId: string) => void;
  revoking: boolean;
}) {
  const when = useWhen();
  const revoked = grant.revokedAt !== null;
  const missingAccess = grantMissingAllSitesAccess(grant);
  const sites = grant.grantedOrigins.length;
  const allSites = hasAllSitesAccess(grant);
  return (
    <li
      aria-label={grant.deviceLabel}
      className="flex flex-wrap items-start justify-between gap-2 py-2"
    >
      <Stack gap="tight" className="min-w-0">
        <Row align="center" gap="snug" wrap>
          <span
            className={
              revoked ? "text-sm text-muted-foreground line-through" : "text-sm"
            }
          >
            {grant.deviceLabel}
          </span>
          {isCurrent ? (
            <Badge variant="positive" size="sm">
              This Chrome
            </Badge>
          ) : null}
          {revoked ? (
            <Badge variant="slate" size="sm">
              Disabled
            </Badge>
          ) : (
            <Badge variant="outline" size="sm">
              {allSites
                ? "All sites allowed"
                : `${sites} ${sites === 1 ? "site" : "sites"} allowed`}
            </Badge>
          )}
          {missingAccess ? (
            <Badge
              variant="warning"
              size="sm"
              title="Chrome hasn't granted broad HTTPS site access to Cubby Capture yet."
            >
              Missing site access
            </Badge>
          ) : null}
        </Row>
        <span className="text-xs text-muted-foreground">
          {revoked
            ? `Disabled ${when(grant.revokedAt!)}`
            : grantActivity(grant, when)}
        </span>
        {missingAccess ? (
          <span className="text-xs text-warning-ink">
            Chrome hasn't granted site access yet. Open the extension to allow
            access.
          </span>
        ) : null}
      </Stack>
      {revoked ? null : (
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={revoking}
          aria-label={`Disable ${grant.deviceLabel}`}
          onClick={() => onRevoke(grant.id)}
        >
          Disable
        </Button>
      )}
    </li>
  );
}

/** This Chrome first, then recently active browsers; never-synced/inactive/disabled fold into history. */
export function ConnectedBrowserList({
  grants,
  nowMs,
  currentGrantId,
  member,
}: {
  grants: readonly BrowserCompanionGrantSummary[];
  nowMs: number;
  currentGrantId: string | null;
  member?: LedgerPartyShortcode;
}) {
  const [pendingDisable, setPendingDisable] =
    useState<BrowserCompanionGrantSummary | null>(null);
  const revokeSelf = useMutation(
    browserCompanion.revokeGrant.mutationOptions(),
  );
  const revokeMember = useMutation(
    browserCompanion.revokeMemberGrant.mutationOptions(),
  );
  const revokePending = member ? revokeMember.isPending : revokeSelf.isPending;
  const revokingGrantId = member
    ? revokeMember.variables?.grantId
    : revokeSelf.variables?.grantId;
  const revokeError = member ? revokeMember.error : revokeSelf.error;
  const isRevokeError = member ? revokeMember.isError : revokeSelf.isError;
  const confirmDisable = () => {
    if (!pendingDisable) return;
    const grantId = pendingDisable.id;
    const onSettled = () => setPendingDisable(null);
    if (member) revokeMember.mutate({ grantId, member }, { onSettled });
    else revokeSelf.mutate({ grantId }, { onSettled });
  };

  const sortRecent = (
    a: BrowserCompanionGrantSummary,
    b: BrowserCompanionGrantSummary,
  ) =>
    Number(b.id === currentGrantId) - Number(a.id === currentGrantId) ||
    (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "") ||
    b.createdAt.localeCompare(a.createdAt);

  const active = grants
    .filter((grant) => isRecentlyActiveGrant(grant, nowMs))
    .sort(sortRecent);
  const history = grants
    .filter((grant) => !isRecentlyActiveGrant(grant, nowMs))
    .sort(
      (a, b) =>
        Number(a.revokedAt !== null) - Number(b.revokedAt !== null) ||
        sortRecent(a, b),
    );
  const hasAnyLive = grants.some((grant) => grant.revokedAt === null);

  return (
    <Stack gap="xs">
      {!hasAnyLive ? (
        <EmptyState size="inline">
          No browser is connected yet. Install Cubby Capture and sign in to
          Cubby in Chrome to sync automatically.
        </EmptyState>
      ) : active.length === 0 ? (
        <EmptyState size="inline">
          No recently active browser yet. Open Cubby Capture in Chrome to sync.
        </EmptyState>
      ) : (
        <GrantList
          ariaLabel="Connected browsers"
          grants={active}
          currentGrantId={currentGrantId}
          revokePending={revokePending}
          revokingGrantId={revokingGrantId}
          onRequestDisable={setPendingDisable}
        />
      )}
      {history.length > 0 ? (
        <Disclosure
          summary={`Inactive & history (${history.length})`}
          keepFolded
        >
          <GrantList
            ariaLabel="Inactive and disabled browsers"
            className="mt-1"
            grants={history}
            currentGrantId={currentGrantId}
            revokePending={revokePending}
            revokingGrantId={revokingGrantId}
            onRequestDisable={setPendingDisable}
          />
        </Disclosure>
      ) : null}
      {isRevokeError ? (
        <ActionFailureNotice
          title="Couldn't disable the browser"
          error={revokeError}
        />
      ) : null}
      <ConfirmDialog
        open={pendingDisable !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDisable(null);
        }}
        title={`Disable ${pendingDisable?.deviceLabel ?? "this browser"}?`}
        description="Cubby Capture in this browser will stop syncing and capturing until signed in again."
        action="Disable browser"
        pendingAction="Disabling…"
        pending={revokePending}
        irreversible
        onConfirm={confirmDisable}
      />
    </Stack>
  );
}

function GrantList({
  ariaLabel,
  className,
  grants,
  currentGrantId,
  revokePending,
  revokingGrantId,
  onRequestDisable,
}: {
  ariaLabel: string;
  className?: string;
  grants: readonly BrowserCompanionGrantSummary[];
  currentGrantId: string | null;
  revokePending: boolean;
  revokingGrantId: string | undefined;
  onRequestDisable: (grant: BrowserCompanionGrantSummary) => void;
}) {
  return (
    <ul
      aria-label={ariaLabel}
      className={
        className
          ? `${className} flex flex-col divide-y divide-border`
          : "flex flex-col divide-y divide-border"
      }
    >
      {grants.map((grant) => (
        <GrantRow
          key={grant.id}
          grant={grant}
          isCurrent={grant.id === currentGrantId}
          revoking={revokePending && revokingGrantId === grant.id}
          onRevoke={() => onRequestDisable(grant)}
        />
      ))}
    </ul>
  );
}
