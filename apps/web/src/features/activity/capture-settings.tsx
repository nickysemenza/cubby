import {
  createRetailerCaptureGrantOut,
  RETAILER_INTAKE_RETAILERS,
  retailerCaptureSettings,
  type RetailerCaptureGrantSummary,
} from "@cubby/schemas/retailer-intake";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { copyText } from "~/lib/clipboard";
import { formatRelative } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/load-failure";
import { Section } from "~/ui/surfaces/section";

const SETTINGS_KEY = ["retailer-capture", "settings"] as const;

async function captureRequest(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;
    throw new Error(body?.message ?? `Request failed (${response.status})`);
  }
  return response.status === 204 ? null : ((await response.json()) as unknown);
}

function grantState(grant: RetailerCaptureGrantSummary) {
  if (grant.revokedAt) return `Revoked ${formatRelative(grant.revokedAt)}`;
  if (grant.lastCaptureAt)
    return `${grant.captureCount} captures · last ${formatRelative(grant.lastCaptureAt)}`;
  return "Active · no captures yet";
}

/**
 * Desktop order capture: one revocable key per retailer account. The key is
 * shown once, for pasting into the private Cubby Capture extension; Cubby keeps
 * only its hash. Revoking here stops the extension on its next capture.
 */
export function CaptureSettings() {
  const settings = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: async () =>
      retailerCaptureSettings.parse(
        await captureRequest("/api/capture/grants"),
      ),
  });
  const [account, setAccount] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = useMutation({
    mutationFn: async (vendorAccountId: string) => {
      const eligible = settings.data?.eligibleAccounts.find(
        (row) => row.vendorAccountId === vendorAccountId,
      );
      if (!eligible) throw new Error("Choose one of your accounts.");
      return createRetailerCaptureGrantOut.parse(
        await captureRequest("/api/capture/grants", {
          method: "POST",
          body: JSON.stringify({
            retailer: eligible.retailer,
            vendorAccountId,
          }),
        }),
      );
    },
    onSuccess: async (out) => {
      setIssuedCode(out.connectionCode);
      setCopied(false);
      await settings.refetch();
    },
  });
  const revoke = useMutation({
    mutationFn: (grantId: string) =>
      captureRequest(`/api/capture/grants/${encodeURIComponent(grantId)}`, {
        method: "DELETE",
      }),
    onSuccess: () => settings.refetch(),
  });

  const accounts = settings.data?.eligibleAccounts ?? [];
  const grants = settings.data?.grants ?? [];
  const live = grants.filter((grant) => !grant.revokedAt);

  return (
    <Section
      headingAs="h2"
      title="Desktop order capture"
      count={live.length}
      caption="Chrome saves summaries from order lists you visit and opens missing receipts automatically. Whole Foods requires separate permission and one matching account. Chrome also opens approved product, return, gift card and tracking pages to fill missing details. Choose pages in Capture settings."
    >
      {settings.isError ? (
        <InlineLoadFailure
          error={settings.error}
          onRetry={() => void settings.refetch()}
        />
      ) : settings.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <div className="flex flex-col gap-3">
          {accounts.length === 0 ? (
            <EmptyState size="inline">
              No supported retailer account is yours yet. Add your account to a
              Vendor whose website is{" "}
              {RETAILER_INTAKE_RETAILERS.amazon.vendorDomains.join(", ")}.
            </EmptyState>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <Picker
                mode="choose"
                label="Account"
                className="w-72"
                value={account}
                options={accounts.map((row) => ({
                  value: row.vendorAccountId,
                  label: `${RETAILER_INTAKE_RETAILERS[row.retailer].label} · ${row.accountLabel}`,
                }))}
                onValueChange={setAccount}
              />
              <Button
                type="button"
                disabled={!account || create.isPending}
                onClick={() => account && create.mutate(account)}
              >
                {live.some((grant) => grant.vendorAccountId === account)
                  ? "Replace capture key"
                  : "Create capture key"}
              </Button>
            </div>
          )}
          {create.isError ? (
            <ActionFailureNotice
              title="Couldn't create a capture key"
              error={create.error}
            />
          ) : null}
          {issuedCode ? (
            <output className="flex flex-col gap-1.5 rounded-sm border border-border p-3">
              <p className="text-sm">
                Paste this connection code into the extension's options. It is
                shown only once.
              </p>
              <code className="font-mono text-xs break-all select-all">
                {issuedCode}
              </code>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void copyText(issuedCode).then(setCopied);
                  }}
                >
                  {copied ? "Copied" : "Copy code"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setIssuedCode(null)}
                >
                  Done
                </Button>
              </div>
            </output>
          ) : null}
          {grants.length > 0 ? (
            <ul className="flex flex-col divide-y divide-border">
              {grants.map((grant) => (
                <li
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="text-sm">
                      {RETAILER_INTAKE_RETAILERS[grant.retailer].label} ·{" "}
                      {grant.accountLabel}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {grantState(grant)}
                    </span>
                  </div>
                  {grant.revokedAt ? null : (
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={revoke.isPending}
                      onClick={() => revoke.mutate(grant.id)}
                    >
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          {revoke.isError ? (
            <ActionFailureNotice title="Couldn't revoke" error={revoke.error} />
          ) : null}
        </div>
      )}
    </Section>
  );
}
