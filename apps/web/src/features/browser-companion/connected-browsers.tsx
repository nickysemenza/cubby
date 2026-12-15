import type { BrowserCompanionGrantSummary } from "@cubby/schemas/browser-companion";
import { useId, useState } from "react";

import { copyText } from "~/lib/clipboard";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { ActionFailureNotice } from "~/ui/primitives/load-failure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  missingPermissions,
  useCreateBrowserGrant,
  useRevokeBrowserGrant,
} from "./browser-companion-data";
import { connectChromeBridge, useChromeBridgeStatus } from "./chrome-bridge";

const DEFAULT_DEVICE_LABEL = "MacBook Chrome";

function useWhen() {
  const now = useDisplayNow();
  return (iso: string) =>
    now === undefined
      ? formatInstant(iso, "monthDayTime")
      : formatRelative(iso, now);
}

/**
 * Issue a key for one Chrome installation. The connection code comes back
 * once; Cubby keeps only its hash, so the code is shown here and nowhere else.
 */
export function ConnectBrowserForm({ compact = false }: { compact?: boolean }) {
  const labelId = useId();
  const [deviceLabel, setDeviceLabel] = useState("");
  const [issued, setIssued] = useState<{
    code: string;
    deviceLabel: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [pairedDirect, setPairedDirect] = useState<{
    deviceLabel: string;
    version: string | null;
  } | null>(null);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const create = useCreateBrowserGrant();
  const bridge = useChromeBridgeStatus();

  const submit = () => {
    const label = deviceLabel.trim() || DEFAULT_DEVICE_LABEL;
    setBridgeError(null);
    setPairedDirect(null);
    create.mutate(
      { deviceLabel: label },
      {
        onSuccess: (out) => {
          if (bridge.status?.installed) {
            void connectChromeBridge(out.connectionCode).then((reply) => {
              if (reply.ok) {
                setPairedDirect({
                  deviceLabel: reply.data.deviceLabel ?? out.grant.deviceLabel,
                  version: reply.data.version,
                });
                setDeviceLabel("");
                bridge.refresh();
              } else {
                setBridgeError(reply.error);
                setIssued({
                  code: out.connectionCode,
                  deviceLabel: out.grant.deviceLabel,
                });
                setCopied(false);
                setDeviceLabel("");
              }
            });
            return;
          }
          setIssued({
            code: out.connectionCode,
            deviceLabel: out.grant.deviceLabel,
          });
          setCopied(false);
          setDeviceLabel("");
        },
      },
    );
  };

  if (pairedDirect)
    return (
      <output
        aria-label="Connected browser"
        className="flex flex-col gap-2 rounded-sm border border-border bg-well/40 p-3"
      >
        <p className="text-sm font-medium">
          Connected {pairedDirect.deviceLabel}
          {pairedDirect.version ? ` (v${pairedDirect.version})` : ""} in one
          click.
        </p>
        <Description size="xs">
          Cubby Capture is paired in this browser and ready to use.
        </Description>
        <Row gap="sm">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setPairedDirect(null)}
          >
            Done
          </Button>
        </Row>
      </output>
    );

  if (issued)
    return (
      <output
        aria-label="New connection code"
        className="flex flex-col gap-2 rounded-sm border border-border bg-well/40 p-3"
      >
        <p className="text-sm font-medium">
          Connection code for {issued.deviceLabel}
        </p>
        <code className="font-mono text-xs break-all select-all">
          {issued.code}
        </code>
        <ol className="list-decimal space-y-0.5 pl-5 text-xs text-muted-foreground">
          <li>
            Install Cubby Capture from the Chrome Web Store trusted-testers
            link, or load it unpacked from <code>chrome://extensions</code>.
          </li>
          <li>Open the extension and paste this code.</li>
          <li>
            Approve the stores it may read, from the extension or under Approved
            stores in Browser Companion settings.
          </li>
        </ol>
        <Description size="xs">
          This code is shown only once. Connect another browser to get a new
          one.
        </Description>
        <Row gap="sm">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              void copyText(issued.code).then(setCopied);
            }}
          >
            {copied ? "Copied" : "Copy code"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setIssued(null)}
          >
            Done
          </Button>
        </Row>
      </output>
    );

  return (
    <Stack gap="xs">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div
          className={
            compact ? "min-w-40 flex-1" : "min-w-48 flex-1 sm:max-w-72"
          }
        >
          <Label htmlFor={labelId} className="mb-1 block text-xs">
            Browser name
          </Label>
          <Input
            id={labelId}
            value={deviceLabel}
            maxLength={80}
            placeholder={DEFAULT_DEVICE_LABEL}
            onChange={(event) => setDeviceLabel(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending
            ? "Connecting…"
            : bridge.status?.installed
              ? "Connect this Chrome"
              : "Connect a browser"}
        </Button>
      </form>
      {bridge.status?.installed ? (
        <Description size="xs">
          Cubby Capture v{bridge.status.version} detected in this browser
          {bridge.status.connected
            ? ` (connected as ${bridge.status.deviceLabel ?? "this browser"}).`
            : " — pairs in one click with no code copy/paste."}
        </Description>
      ) : null}
      {bridgeError ? <Description size="xs">{bridgeError}</Description> : null}
      {create.isError ? (
        <ActionFailureNotice
          title="Couldn't connect a browser"
          error={create.error}
        />
      ) : null}
    </Stack>
  );
}

function grantActivity(
  grant: BrowserCompanionGrantSummary,
  when: (iso: string) => string,
) {
  const parts: string[] = [];
  if (grant.extensionVersion) parts.push(`v${grant.extensionVersion}`);
  parts.push(
    grant.lastSeenAt ? `seen ${when(grant.lastSeenAt)}` : "not synced yet",
  );
  parts.push(
    grant.captureCount === 0
      ? "no captures yet"
      : `${grant.captureCount} ${grant.captureCount === 1 ? "capture" : "captures"}${grant.lastCaptureAt ? `, last ${when(grant.lastCaptureAt)}` : ""}`,
  );
  return parts.join(" · ");
}

const MAX_LISTED_MISSING = 5;

function summarizeList(items: readonly string[]): string {
  const unique = [...new Set(items)].map((item) =>
    item === "*" ? "all sites" : item,
  );
  if (unique.length <= MAX_LISTED_MISSING) return unique.join(", ");
  return `${unique.slice(0, MAX_LISTED_MISSING).join(", ")} and ${unique.length - MAX_LISTED_MISSING} more`;
}

function GrantRow({
  grant,
  approvedDomains,
  onRevoke,
  revoking,
}: {
  grant: BrowserCompanionGrantSummary;
  approvedDomains: readonly string[];
  onRevoke: (grantId: string) => void;
  revoking: boolean;
}) {
  const when = useWhen();
  const revoked = grant.revokedAt !== null;
  const missing = missingPermissions(grant, approvedDomains);
  const sites = grant.grantedOrigins.length;
  const allSites = grant.grantedOrigins.some(
    (origin) =>
      origin === "https://*/*" ||
      origin === "*://*/*" ||
      origin === "<all_urls>",
  );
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
          {revoked ? (
            <Badge variant="slate" size="sm">
              Revoked
            </Badge>
          ) : (
            <Badge variant="outline" size="sm">
              {allSites
                ? "All sites allowed"
                : `${sites} ${sites === 1 ? "site" : "sites"} allowed`}
            </Badge>
          )}
          {missing.length > 0 ? (
            <Badge
              variant="warning"
              size="sm"
              title={`Chrome hasn't granted access to ${summarizeList(missing)}.`}
            >
              {missing.includes("*")
                ? "Missing access: all sites"
                : `Missing access: ${missing.length} ${missing.length === 1 ? "store" : "stores"}`}
            </Badge>
          ) : null}
        </Row>
        <span className="text-xs text-muted-foreground">
          {revoked
            ? `Revoked ${when(grant.revokedAt!)}`
            : grantActivity(grant, when)}
        </span>
        {missing.length > 0 ? (
          <span className="text-xs text-warning-ink">
            Approved for {summarizeList(missing)}, but this browser hasn't
            allowed access yet. Open the extension to grant access.
          </span>
        ) : null}
      </Stack>
      {revoked ? null : (
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={revoking}
          aria-label={`Revoke ${grant.deviceLabel}`}
          onClick={() => onRevoke(grant.id)}
        >
          Revoke
        </Button>
      )}
    </li>
  );
}

/** Every key this member issued, live first; revoked ones stay for the record. */
export function ConnectedBrowserList({
  grants,
  approvedDomains,
}: {
  grants: readonly BrowserCompanionGrantSummary[];
  approvedDomains: readonly string[];
}) {
  const revoke = useRevokeBrowserGrant();
  const ordered = [...grants].sort(
    (a, b) =>
      Number(a.revokedAt !== null) - Number(b.revokedAt !== null) ||
      b.createdAt.localeCompare(a.createdAt),
  );
  return (
    <Stack gap="xs">
      {grants.every((grant) => grant.revokedAt !== null) ? (
        <EmptyState size="inline">No browser is connected yet.</EmptyState>
      ) : null}
      {ordered.length > 0 ? (
        <ul
          aria-label="Connected browsers"
          className="flex flex-col divide-y divide-border"
        >
          {ordered.map((grant) => (
            <GrantRow
              key={grant.id}
              grant={grant}
              approvedDomains={approvedDomains}
              revoking={
                revoke.isPending && revoke.variables?.grantId === grant.id
              }
              onRevoke={(grantId) => revoke.mutate({ grantId })}
            />
          ))}
        </ul>
      ) : null}
      {revoke.isError ? (
        <ActionFailureNotice
          title="Couldn't revoke the browser"
          error={revoke.error}
        />
      ) : null}
    </Stack>
  );
}
