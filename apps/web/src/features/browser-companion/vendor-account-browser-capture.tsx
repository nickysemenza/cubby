import type {
  BrowserPolicyResolution,
  VendorAccountBrowserOverrideField,
  VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/load-failure";
import { StatusText } from "~/ui/primitives/status-text";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  storeApproved,
  useBrowserCompanionOverview,
  useRefreshBrowserCompanion,
} from "./browser-companion-data";
import { SignInHandoffList } from "./sign-in-handoffs";

type StoredOverrides = Record<
  VendorAccountBrowserOverrideField,
  boolean | null
>;

/** Writes one override; `null` returns the account to the member default. */
export type WriteOverride = (
  field: VendorAccountBrowserOverrideField,
  value: boolean | null,
) => Promise<unknown>;

const MODES = [
  {
    field: "browserPassiveCaptureOverride",
    policy: "passiveCapture",
    label: "Capture order pages",
    description: "Record an order page you open at this store.",
  },
  {
    field: "browserQuietBackfillOverride",
    policy: "quietBackfill",
    label: "Find missing orders",
    description:
      "When you view this store's order list, automatically open each order Cubby is missing or hasn't itemized in a background tab, up to your daily page limit, and add product links and photos to the rest.",
  },
  {
    field: "browserBackgroundFetchOverride",
    policy: "backgroundFetch",
    label: "Fetch order details in the background",
    description:
      "Open an order page Cubby has seen, or the store's own order link, in a quiet tab to fill in items.",
  },
] as const satisfies readonly {
  field: VendorAccountBrowserOverrideField;
  policy: keyof Pick<
    VendorAccountBrowserPolicy,
    "passiveCapture" | "quietBackfill" | "backgroundFetch"
  >;
  label: string;
  description: string;
}[];

type Resolution = Pick<
  BrowserPolicyResolution,
  "mode" | "value" | "canReset"
> & {
  /** Unknown when Cubby resolved no policy for this account. */
  fallbackValue?: boolean;
};

/**
 * The account's own state when Cubby has no resolved policy for it (another
 * member's account, or a store with no known website): the stored override,
 * with the member default unknown here.
 */
const storedResolution = (stored: boolean | null): Resolution => ({
  mode: stored === null ? "inherit" : "explicit",
  value: stored ?? false,
  canReset: stored !== null,
});

function OverrideRow({
  label,
  description,
  resolution,
  disabled,
  onSet,
}: {
  label: string;
  description: string;
  resolution: Resolution;
  disabled: boolean;
  onSet: (value: boolean | null) => void;
}) {
  const id = useId();
  const inherited = resolution.mode === "inherit";
  return (
    <fieldset
      aria-label={label}
      className="m-0 flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-0 px-0 py-1.5 text-sm"
    >
      <div className="min-w-0 flex-1">
        <Row align="center" gap="snug" wrap>
          <label htmlFor={id} className="font-medium">
            {label}
          </label>
          {inherited ? (
            <Badge variant="slate" size="sm">
              Inherited from member default
            </Badge>
          ) : (
            <Badge variant="info" size="sm">
              Overridden
            </Badge>
          )}
        </Row>
        <span className="block text-xs text-muted-foreground">
          {description}
          {resolution.fallbackValue !== undefined && !inherited
            ? ` Member default is ${resolution.fallbackValue ? "on" : "off"}.`
            : null}
        </span>
      </div>
      <Row align="center" gap="sm">
        {resolution.canReset ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            aria-label={`Reset ${label} to default`}
            onClick={() => onSet(null)}
          >
            Reset to default
          </Button>
        ) : null}
        <Switch
          id={id}
          checked={resolution.value}
          disabled={disabled}
          onCheckedChange={(next) => onSet(next)}
        />
      </Row>
    </fieldset>
  );
}

/**
 * VendorAccount → Browser capture: the three capture modes layered over the
 * member's Browser Companion defaults (FieldResolution `inherit` until set
 * here, then `explicit`), whether the store is approved, and whether capture
 * is actually working at this store. Exported apart from the slot so the
 * write is a seam.
 */
export function BrowserCapturePanel({
  vendorAccountId,
  stored,
  write,
}: {
  vendorAccountId: string;
  stored: StoredOverrides;
  write: WriteOverride;
}) {
  const overview = useBrowserCompanionOverview();
  const refresh = useRefreshBrowserCompanion();
  const now = useDisplayNow();
  const [pending, setPending] =
    useState<VendorAccountBrowserOverrideField | null>(null);
  if (overview.isError)
    return (
      <InlineLoadFailure
        error={overview.error}
        onRetry={() => void overview.refetch()}
      />
    );
  if (!overview.data) return <StatusText>Loading browser capture…</StatusText>;
  const policy = overview.data.vendorAccounts.find(
    (entry) => entry.vendorAccountId === vendorAccountId,
  );
  const handoffs = overview.data.handoffs.filter(
    (handoff) => handoff.vendorAccountId === vendorAccountId,
  );
  const live = overview.data.grants.some((grant) => grant.revokedAt === null);
  const approved = policy
    ? storeApproved(
        policy.vendorDomains,
        overview.data.settings,
        overview.data.builtInDeniedDomains,
      )
    : null;
  const set = (
    field: VendorAccountBrowserOverrideField,
    value: boolean | null,
  ) => {
    setPending(field);
    void write(field, value)
      .catch(() => {
        // SILENT: the entity update mutation already toasts the failure.
      })
      .finally(() => {
        setPending(null);
        void refresh();
      });
  };
  const settingsLink = (
    <Link
      to="/settings"
      hash="browser-companion"
      className="text-xs underline underline-offset-2"
    >
      Browser Companion settings
    </Link>
  );

  return (
    <Stack gap="md">
      <Description size="xs">
        Each mode follows your Browser Companion default until you set it here.
        Reset returns it to the default.
      </Description>
      {policy ? null : (
        <Description size="xs">
          Effective settings and capture health show for your own accounts at
          stores with a known website. Overrides set here still apply.
        </Description>
      )}
      {policy && approved === false && policy.vendorDomains.length > 0 ? (
        <StatusText as="p" tone="warning" className="text-xs">
          {policy.vendorDomains[0]} isn&apos;t an approved store yet, so modes
          that follow your default stay off here. Approve it from the extension
          or in {settingsLink}.
        </StatusText>
      ) : null}
      <div className="divide-y divide-border/60">
        {MODES.map((mode) => (
          <OverrideRow
            key={mode.field}
            label={mode.label}
            description={mode.description}
            resolution={
              policy
                ? policy[mode.policy]
                : storedResolution(stored[mode.field])
            }
            disabled={pending === mode.field}
            onSet={(value) => set(mode.field, value)}
          />
        ))}
      </div>
      {policy ? (
        <Stack gap="xs" aria-label="Capture health">
          <h3 className="text-sm font-semibold">Capture health</h3>
          <Row align="center" gap="sm" wrap className="text-xs">
            <span className="text-muted-foreground">
              Last capture{" "}
              {policy.health.lastCaptureAt
                ? now === undefined
                  ? formatInstant(policy.health.lastCaptureAt, "monthDayTime")
                  : formatRelative(policy.health.lastCaptureAt, now)
                : "never"}
            </span>
            {!live ? (
              <Badge variant="slate" size="sm">
                No browser connected
              </Badge>
            ) : policy.health.chromePermissionHealthy ? (
              <Badge variant="positive" size="sm">
                Chrome access granted
              </Badge>
            ) : (
              <Badge variant="warning" size="sm">
                Chrome access missing
              </Badge>
            )}
            {policy.health.needsHumanCount > 0 ? (
              <Badge variant="warning" size="sm">
                Waiting for sign-in
              </Badge>
            ) : null}
          </Row>
          {live && !policy.health.chromePermissionHealthy ? (
            <StatusText as="p" tone="warning" className="text-xs">
              Cubby allows capture here, but no connected browser has granted
              access to {policy.vendorDomains.join(", ")}. Open the extension to
              grant it.
            </StatusText>
          ) : null}
          <SignInHandoffList handoffs={handoffs} />
        </Stack>
      ) : null}
      <div>{settingsLink}</div>
    </Stack>
  );
}

/** Detail slot `vendorAccount.browser-capture`. */
export function VendorAccountBrowserCapture({
  record,
}: {
  record: DetailRecordOf<"vendorAccount">;
}) {
  const update = useUpdateMutation({
    mutationFn: entityMutationOptionsFactory("vendorAccount", "update"),
    entity: "vendorAccount",
  });
  return (
    <BrowserCapturePanel
      vendorAccountId={record.id}
      stored={{
        browserPassiveCaptureOverride: record.browserPassiveCaptureOverride,
        browserQuietBackfillOverride: record.browserQuietBackfillOverride,
        browserBackgroundFetchOverride: record.browserBackgroundFetchOverride,
      }}
      write={(field, value) =>
        update.mutateAsync({ id: record.id, data: { [field]: value } })
      }
    />
  );
}
