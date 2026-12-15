import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { PurchaseDetailActions } from "~/entity/entity-detail/report-slot";
import { runHref } from "~/entity/routing/purchase-import-links";
import { VendorAccountMailHistory } from "~/features/email/import-mail-history";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";

import {
  captureUrlWithChrome,
  runChromeTasks,
  useChromeBridgeStatus,
  wakeChromeAgentCommands,
} from "./chrome-bridge";

function isHttps(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function openUrlInChrome(url: string) {
  const res = await captureUrlWithChrome({
    url,
    destination: "auto",
    openVisible: true,
  });
  if (!res.ok) toast.error(res.error);
}

const REVIEW_REASON_LABELS: Record<string, string> = {
  existing_browser_hold: "Already held for review in Cubby",
  identity_mismatch: "Page didn’t match this order",
  unreadable: "Couldn’t read order details from this page",
  order_identity_conflict: "Page showed conflicting order numbers",
  vendor_unknown: "Store isn’t linked to a Vendor yet",
  vendor_ambiguous: "More than one Vendor matches this store",
};

function formatReviewMessage(
  summary: string | undefined,
  reasons: readonly string[] | undefined,
): string {
  const mapped = (reasons ?? [])
    .map(
      (reason) => REVIEW_REASON_LABELS[reason] ?? reason.replaceAll("_", " "),
    )
    .filter(Boolean);
  if (mapped.length > 0) return mapped.join(" · ");
  return summary || "Needs review in Chrome.";
}

function reportChromeFailure(
  res: { error: string; needsHuman?: boolean },
  openUrl: string | null,
) {
  if (res.needsHuman && openUrl) {
    toast.warning(res.error, {
      action: {
        label: "Open in Chrome",
        onClick: () => {
          void openUrlInChrome(openUrl);
        },
      },
    });
    return;
  }
  toast.error(res.error);
}

/** Header actions on a VendorAccount page: mail import + live Chrome enrichment. */
export function VendorAccountHeaderActions({
  record,
}: {
  record: DetailRecordOf<"vendorAccount">;
}) {
  const { status } = useChromeBridgeStatus();
  const [running, setRunning] = useState(false);
  const [offerOpenStore, setOfferOpenStore] = useState(false);
  const queryClient = useQueryClient();

  const canRunChrome = Boolean(status?.connected && !status.paused);
  const vendorQuery = useQuery({
    ...entityDetailFor("vendor").queryOptions(record.vendorId),
    enabled: canRunChrome,
  });
  const vendorWebsite = isHttps(vendorQuery.data?.website)
    ? vendorQuery.data.website
    : null;

  const openAction = vendorWebsite
    ? {
        label: `Open ${record.vendorName} in Chrome`,
        onClick: () => {
          void openUrlInChrome(vendorWebsite);
        },
      }
    : undefined;

  const handleEnrichOrders = async () => {
    setRunning(true);
    try {
      const res = await runChromeTasks({ vendorAccountId: record.id });
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      const { ran, completed, needsHuman, idleReason } = res.data;
      if (ran === 0) {
        if (
          vendorWebsite &&
          (idleReason === "no_gaps" || idleReason === "paused")
        ) {
          setOfferOpenStore(true);
        }
        toast.info(
          idleReason === "no_gaps"
            ? "No direct order URLs queued for this account. Open the store in Chrome to sign in or browse orders."
            : idleReason === "daily_cap"
              ? "Daily Chrome background limit reached."
              : idleReason === "paused"
                ? "This vendor account is cooling down after a sign-in or challenge."
                : "No Chrome tasks ran right now.",
          openAction ? { action: openAction } : undefined,
        );
      } else if (needsHuman > 0) {
        if (vendorWebsite) setOfferOpenStore(true);
        toast.warning(
          `Ran ${ran} task${ran === 1 ? "" : "s"} (${completed} enriched); sign-in or challenge needed in Chrome.`,
          openAction ? { action: openAction } : undefined,
        );
      } else {
        setOfferOpenStore(false);
        toast.success(
          `Enriched ${completed} of ${ran} order${ran === 1 ? "" : "s"} in Chrome.`,
        );
      }
      void invalidateOperationTags(
        queryClient,
        rippleFor(["purchase", "product", "image"]),
      );
    } finally {
      setRunning(false);
    }
  };

  return (
    <Row gap="xs" wrap>
      {canRunChrome ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          onClick={() => void handleEnrichOrders()}
        >
          {running ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
          {running ? "Enriching…" : "Enrich orders in Chrome"}
        </Button>
      ) : null}
      {canRunChrome && offerOpenStore && vendorWebsite ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void openUrlInChrome(vendorWebsite)}
        >
          Open {record.vendorName} in Chrome
        </Button>
      ) : null}
      <VendorAccountMailHistory record={record} />
    </Row>
  );
}

/** Header actions on a Purchase page: Chrome enrichment + report actions. */
export function PurchaseHeaderActions({
  record,
}: {
  record: DetailRecordOf<"purchase">;
}) {
  return (
    <>
      <PurchaseChromeEnrichAction record={record} />
      <PurchaseDetailActions record={record} />
    </>
  );
}

/** Start a Pi-durable Purchase investigation & repair Run using Chrome. */
function PurchaseChromeEnrichAction({
  record,
}: {
  record: DetailRecordOf<"purchase">;
}) {
  const { status } = useChromeBridgeStatus();
  const [starting, setStarting] = useState(false);
  const navigate = useNavigate();
  const orderUrl = isHttps(record.orderUrl) ? record.orderUrl : null;
  if (!status?.connected || status.paused) return null;

  const handleInvestigate = async () => {
    setStarting(true);
    try {
      const response = await fetch("/api/import/purchase-repair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          purchaseShortcode: record.id,
          mode: "repair",
          ...(orderUrl ? { url: orderUrl } : {}),
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(body?.error ?? "Could not start Chrome investigation.");
        return;
      }
      const data = (await response.json()) as {
        runId: string;
        runShortcode: string;
      };
      void wakeChromeAgentCommands();
      toast.success("Started Chrome investigation & repair.");
      void navigate({ to: runHref(data.runShortcode) });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not start Chrome investigation.",
      );
    } finally {
      setStarting(false);
    }
  };

  return (
    <Row gap="xs">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={starting}
        onClick={() => void handleInvestigate()}
      >
        {starting ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
        {starting ? "Starting…" : "Investigate in Chrome"}
      </Button>
      {orderUrl ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void openUrlInChrome(orderUrl)}
        >
          Open order
        </Button>
      ) : null}
    </Row>
  );
}

/** Trigger one Product refresh (hero photo + specs) in Chrome. */
export function ProductChromeRefreshAction({
  record,
}: {
  record: DetailRecordOf<"product">;
}) {
  const { status } = useChromeBridgeStatus();
  const [running, setRunning] = useState(false);
  const queryClient = useQueryClient();
  const listingUrl =
    record.externalIds.find((entry) => isHttps(entry.url))?.url ?? null;
  if (!status?.connected || status.paused || !listingUrl) return null;

  const handleRun = async () => {
    setRunning(true);
    try {
      const res = await captureUrlWithChrome({
        url: listingUrl,
        destination: "product",
        targetProductId: record.id,
      });
      if (!res.ok) {
        reportChromeFailure(res, listingUrl);
        return;
      }
      if (res.data.stage === "needs_review") {
        toast.warning(
          formatReviewMessage(res.data.summary, res.data.reviewReasons),
          {
            action: {
              label: "Open in Chrome",
              onClick: () => {
                void openUrlInChrome(listingUrl);
              },
            },
          },
        );
      } else {
        toast.success(
          res.data.attachedMediaCount
            ? "Refreshed product and added photo from Chrome."
            : res.data.summary || "Refreshed product from Chrome.",
        );
      }
      void invalidateOperationTags(
        queryClient,
        rippleFor(["purchase", "product", "image"]),
      );
    } finally {
      setRunning(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={running}
      onClick={() => void handleRun()}
    >
      {running ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
      {running ? "Refreshing…" : "Refresh in Chrome"}
    </Button>
  );
}

/**
 * Fallback button inside the Recipe URL scraper: fetches via the member's
 * signed-in Chrome tab (bypassing server-side bot walls) and saves/dedupes.
 */
export function GrabRecipeWithChromeButton({
  url,
  disabled,
}: {
  url: string | null | undefined;
  disabled?: boolean;
}) {
  const { status } = useChromeBridgeStatus();
  const [running, setRunning] = useState(false);
  const [savedShortcode, setSavedShortcode] = useState<string | null>(null);
  const queryClient = useQueryClient();
  if (!status?.connected || status.paused) return null;
  const validUrl = isHttps(url) ? url : null;

  const handleGrab = async () => {
    if (!validUrl) return;
    setRunning(true);
    setSavedShortcode(null);
    try {
      const res = await captureUrlWithChrome({
        url: validUrl,
        destination: "recipe",
      });
      if (!res.ok) {
        reportChromeFailure(res, validUrl);
        return;
      }
      const code = res.data.shortcode ?? null;
      setSavedShortcode(code);
      toast.success(
        res.data.stage === "updated"
          ? "Recipe is already in Cubby."
          : "Recipe captured via Chrome.",
      );
      void invalidateOperationTags(queryClient, rippleFor(["recipe", "image"]));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Row gap="xs" align="center" className="shrink-0">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || running || !validUrl}
        onClick={() => void handleGrab()}
      >
        {running ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
        {running ? "Grabbing…" : "Grab with Chrome"}
      </Button>
      {savedShortcode ? (
        <EntityRefLink entity="recipe" id={savedShortcode} />
      ) : null}
    </Row>
  );
}
