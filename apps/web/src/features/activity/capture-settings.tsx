import {
  browserCompanionOverview,
  createBrowserCompanionGrantOut,
  type BrowserCompanionGrantSummary,
} from "@cubby/schemas/browser-companion";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { copyText } from "~/lib/clipboard";
import { formatRelative } from "~/lib/date-format";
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

function grantState(grant: BrowserCompanionGrantSummary) {
  if (grant.revokedAt) return `Revoked ${formatRelative(grant.revokedAt)}`;
  if (grant.lastCaptureAt)
    return `${grant.captureCount} captures · last ${formatRelative(grant.lastCaptureAt)}`;
  return "Active · no captures yet";
}

/**
 * Browser Companion keys: one revocable key per connected browser. The key is
 * shown once, for pasting into the Cubby extension; Cubby keeps only its hash.
 * Revoking here stops the extension on its next request.
 */
export function CaptureSettings() {
  const settings = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: async () =>
      browserCompanionOverview.parse(
        await captureRequest("/api/capture/grants"),
      ),
  });
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = useMutation({
    mutationFn: async () =>
      createBrowserCompanionGrantOut.parse(
        await captureRequest("/api/capture/grants", {
          method: "POST",
          body: JSON.stringify({ deviceLabel: "Chrome" }),
        }),
      ),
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

  const grants = settings.data?.grants ?? [];
  const live = grants.filter((grant) => !grant.revokedAt);

  return (
    <Section
      headingAs="h2"
      title="Browser Companion"
      count={live.length}
      caption="The Cubby extension captures order pages you open on approved sites and clips pages you choose. Each connected browser has its own key."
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
          {live.length === 0 ? (
            <EmptyState size="inline">No browser is connected yet.</EmptyState>
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <Button
              type="button"
              disabled={create.isPending}
              onClick={() => create.mutate()}
            >
              Connect a browser
            </Button>
          </div>
          {create.isError ? (
            <ActionFailureNotice
              title="Couldn't connect a browser"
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
                    <span className="text-sm">{grant.deviceLabel}</span>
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
