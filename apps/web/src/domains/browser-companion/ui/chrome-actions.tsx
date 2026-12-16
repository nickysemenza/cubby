import type { StartPurchaseRepairInput } from "@cubby/schemas/browser-repair";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { VendorAccountMailHistory } from "~/domains/email/ui/import-mail-history";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { PurchaseDetailActions } from "~/entity/entity-detail/report-slot";
import { runHref } from "~/entity/routing/purchase-import-links";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";

import {
  captureUrlWithChrome,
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

/**
 * Single unified Chrome entrypoint across Purchase, VendorAccount, and Product
 * pages: starts a Pi-durable `purchase_repair` Run, wakes Chrome, and navigates
 * straight to the live Run view.
 */
function StartInvestigationButton({
  payload,
}: {
  payload: StartPurchaseRepairInput;
}) {
  const { status } = useChromeBridgeStatus();
  const [starting, setStarting] = useState(false);
  const navigate = useNavigate();
  const publicResearch =
    "publicResearch" in payload && payload.publicResearch === true;
  if (!publicResearch && (!status?.connected || status.paused)) return null;
  const label = publicResearch
    ? "Search public web by barcode"
    : "Investigate in Chrome";
  const errorMessage = publicResearch
    ? "Could not start public product research."
    : "Could not start Chrome investigation.";

  const handleInvestigate = async (includedOnly = false) => {
    setStarting(true);
    try {
      const response = await fetch("/api/import/purchase-repair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          publicResearch && "productShortcode" in payload
            ? {
                productShortcode: payload.productShortcode,
                mode: "public_product_research",
                ...(includedOnly && { includedOnly: true }),
              }
            : payload,
        ),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(body?.error ?? errorMessage);
        return;
      }
      const data = (await response.json()) as {
        runId: string;
        runShortcode: string;
      };
      if (!publicResearch) void wakeChromeAgentCommands();
      toast.success(
        publicResearch
          ? "Started public product research."
          : "Started Chrome investigation.",
      );
      void navigate({ to: runHref(data.runShortcode) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : errorMessage);
    } finally {
      setStarting(false);
    }
  };

  if (publicResearch)
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={starting}
          render={<Button type="button" variant="outline" size="sm" />}
        >
          {starting ? "Starting…" : label}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => void handleInvestigate()}>
            Use normal paid fallback
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void handleInvestigate(true)}>
            Use included credits and plan only
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={starting}
      onClick={() => void handleInvestigate()}
    >
      {starting ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
      {starting ? "Starting…" : label}
    </Button>
  );
}

/** Header actions on a VendorAccount page: Chrome investigation + mail import. */
export function VendorAccountHeaderActions({
  record,
}: {
  record: DetailRecordOf<"vendorAccount">;
}) {
  return (
    <Row gap="xs" wrap>
      <StartInvestigationButton
        payload={{ vendorAccountShortcode: record.id, mode: "repair" }}
      />
      <VendorAccountMailHistory record={record} />
    </Row>
  );
}

/** Header actions on a Purchase page: Chrome investigation + report actions. */
export function PurchaseHeaderActions({
  record,
}: {
  record: DetailRecordOf<"purchase">;
}) {
  const orderUrl = isHttps(record.orderUrl) ? record.orderUrl : null;
  return (
    <>
      <StartInvestigationButton
        payload={{
          purchaseShortcode: record.id,
          mode: "repair",
          ...(orderUrl ? { url: orderUrl } : {}),
        }}
      />
      <PurchaseDetailActions record={record} />
    </>
  );
}

/** Header action on a Product page: Pi-durable Chrome investigation & enrichment. */
export function ProductChromeRefreshAction({
  record,
}: {
  record: DetailRecordOf<"product">;
}) {
  const listingUrl =
    record.externalIds.find((entry) => isHttps(entry.url))?.url ?? null;
  return (
    <Row gap="xs" wrap>
      <StartInvestigationButton
        payload={{
          productShortcode: record.id,
          mode: "investigate",
          publicResearch: true,
        }}
      />
      <StartInvestigationButton
        payload={{
          productShortcode: record.id,
          mode: "repair",
          ...(listingUrl ? { url: listingUrl } : {}),
        }}
      />
    </Row>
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
