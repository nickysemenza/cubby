import { REMINDER_COMPLETED_WINDOW_DAYS } from "@cubby/schemas/calendar";
import type {
  CalendarCredential,
  CalendarRotateCredential,
} from "@cubby/schemas/calendar";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";

import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { KeyIcon } from "~/ui/icons/key.gen";
import { SyncIcon } from "~/ui/icons/sync.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { GoogleCalendarPicker } from "./google-calendar-picker";

const FEEDS = [
  { file: "all.ics", label: "Everything" },
  { file: "meals.ics", label: "Meals" },
  { file: "tasks.ics", label: "Tasks" },
  { file: "outings.ics", label: "Outings" },
  { file: "garden.ics", label: "Garden" },
] as const;

const caldavUrl = (origin: string) => `${origin}/api/caldav/`;

/** `webcal` hands subscriptions directly to Calendar.app on Apple devices. */
function feedUrl(origin: string, token: string, file: string): string {
  return `${origin.replace(/^https?:/, "webcal:")}/api/calendar/${token}/${file}`;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        void copyTextWithToast(value, `${label} copied`);
      }}
    >
      <CopyIcon className="size-3" aria-hidden />
      Copy
    </Button>
  );
}

function CredentialValue({
  label,
  value,
  secret = false,
}: {
  label: string;
  value: string;
  secret?: boolean;
}) {
  return (
    <Stack gap="xs" className="rounded border border-border px-4 py-3">
      <Row align="center" justify="between" gap="sm">
        <span className="text-sm font-medium">{label}</span>
        <CopyButton value={value} label={label} />
      </Row>
      <code
        className={`font-mono text-xs break-all ${
          secret ? "text-foreground select-all" : "text-muted-foreground"
        }`}
      >
        {value}
      </code>
    </Stack>
  );
}

function CalendarAccessError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <InlineLoadFailure
      error={error}
      title="calendar access"
      onRetry={onRetry}
    />
  );
}

function CalendarConnectionStatus({
  caldav,
  error,
  isPending,
}: {
  caldav:
    | {
        ready: boolean;
        refreshFailedAt?: string | null;
      }
    | null
    | undefined;
  error: unknown;
  isPending: boolean;
}) {
  if (isPending) return <StatusText>Checking Calendar connection…</StatusText>;
  if (error !== null && error !== undefined) {
    return (
      <InlineLoadFailure error={error} title="calendar connection status" />
    );
  }
  if (caldav?.refreshFailedAt) {
    return (
      <StatusText tone="warning">
        Calendar refresh needs attention. Recent changes may take longer to
        appear.
      </StatusText>
    );
  }
  if (caldav?.ready)
    return <StatusText>Calendar connection is ready.</StatusText>;
  return (
    <StatusText>
      Calendar is preparing its first publication. Try again shortly.
    </StatusText>
  );
}

function SetupNotes() {
  return (
    <Stack
      gap="xs"
      className="rounded border border-border bg-well/25 px-4 py-3"
    >
      <span className="text-sm font-medium">Calendar.app setup</span>
      <Description size="xs">
        On macOS, open Calendar → Settings → Accounts → + → Other CalDAV
        Account, choose Manual, then enter the server, username, and app
        password. Cubby exposes editable Tasks, Completed Tasks, and Meals
        calendars.
      </Description>
      <Description size="xs">
        Rename and reschedule Tasks, and create, rename, and reschedule Meals in
        Calendar. Timed meals snap to Cubby meal slots; Calendar notes show
        read-only Cubby metadata (project, trade, recipes, calories, cost,
        macros). Edits to notes, locations, alerts, and other Calendar-only
        fields are discarded.
      </Description>
      <Description size="xs">
        Turn on Reminders for the same account to add My Cubby Reminders (Tasks
        assigned to you) and Cubby Reminders (unassigned and other household
        Tasks, plus the last {REMINDER_COMPLETED_WINDOW_DAYS} days of completed
        Tasks). Reminder notes show project, trade, status, and subtask counts.
        Create, rename, reschedule, check off, and reopen them in Reminders;
        Cubby picks a trade for each new reminder.
      </Description>
      <Description size="xs">Delete Tasks and Meals in Cubby.</Description>
    </Stack>
  );
}

function CalendarAppPasswordSection({
  credential,
  issued,
  isRotating,
  isRevoking,
  onRotate,
  onRevoke,
}: {
  credential: CalendarCredential | undefined;
  issued: CalendarRotateCredential | null;
  isRotating: boolean;
  isRevoking: boolean;
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const username = issued?.username ?? credential?.username ?? "";
  const origin = globalThis.window?.location.origin ?? "";

  if (issued) {
    return (
      <Stack gap="md">
        <StatusText tone="warning">
          Copy this password now. Cubby stores only its hash and cannot show it
          again.
        </StatusText>
        <CredentialValue label="Server" value={caldavUrl(origin)} />
        <CredentialValue label="Username" value={issued.username} />
        <CredentialValue label="App password" value={issued.password} secret />
        <SetupNotes />
        <Row justify="end">
          <Button variant="outline" onClick={onRotate} disabled={isRotating}>
            {isRotating ? "Generating…" : "Replace password"}
          </Button>
        </Row>
      </Stack>
    );
  }

  if (!credential) return <StatusText>Loading Calendar access…</StatusText>;

  return (
    <Stack gap="md">
      {credential.configured ? (
        <>
          <StatusText>
            A Calendar app password is active. Generate a replacement to add
            another device; the old password will stop working.
          </StatusText>
          <CredentialValue label="Server" value={caldavUrl(origin)} />
          <CredentialValue label="Username" value={username} />
          <SetupNotes />
          <Row justify="end" gap="sm" wrap>
            <Button variant="outline" disabled={isRevoking} onClick={onRevoke}>
              {isRevoking ? "Revoking…" : "Revoke access"}
            </Button>
            <Button disabled={isRotating} onClick={onRotate}>
              {isRotating ? "Generating…" : "Replace password"}
            </Button>
          </Row>
        </>
      ) : (
        <>
          <StatusText>
            Create a separate app password to add Cubby as a CalDAV account in
            Calendar. It is distinct from read-only subscriptions below.
          </StatusText>
          <SetupNotes />
          <Row justify="end">
            <Button disabled={isRotating} onClick={onRotate}>
              <KeyIcon className="size-3" aria-hidden />
              {isRotating ? "Generating…" : "Create app password"}
            </Button>
          </Row>
        </>
      )}
    </Stack>
  );
}

function FeedRow({
  origin,
  token,
  file,
  label,
}: {
  origin: string;
  token: string;
  file: string;
  label: string;
}) {
  const url = feedUrl(origin, token, file);
  return (
    <Stack gap="xs" className="rounded border border-border px-4 py-2">
      <Row align="center" justify="between" gap="sm">
        <span className="font-medium">{label}</span>
        <Row gap="xs" className="shrink-0">
          <CopyButton value={url} label={`${label} URL`} />
          <a
            href={url}
            className={cn(buttonVariants({ variant: "secondary", size: "sm" }))}
          >
            Subscribe
          </a>
        </Row>
      </Row>
      <span className="font-mono text-xs break-all text-muted-foreground">
        {url}
      </span>
    </Stack>
  );
}

function CalendarSubscriptionSection({
  token,
  isPending,
  error,
  isRotating,
  onCreateOrRotate,
  onRetry,
}: {
  token: string | null;
  isPending: boolean;
  error: unknown;
  isRotating: boolean;
  onCreateOrRotate: () => void;
  onRetry: () => void;
}) {
  const origin = globalThis.window?.location.origin ?? "";

  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <span className="text-sm font-medium">Read-only subscriptions</span>
        <Description size="xs">
          Subscribe for an hourly view of meals, task due dates, outings and
          garden dates. These calendars cannot create or edit Cubby records.
        </Description>
      </Stack>
      {token ? (
        <>
          {FEEDS.map((feed) => (
            <FeedRow key={feed.file} origin={origin} token={token} {...feed} />
          ))}
          <StatusText tone="warning">
            Anyone with these URLs can read the records in these feeds.
            Regenerating them breaks every existing subscription.
          </StatusText>
          <Row justify="end">
            <Button
              variant="outline"
              size="sm"
              disabled={isRotating}
              onClick={onCreateOrRotate}
            >
              {isRotating ? "Regenerating…" : "Regenerate URLs"}
            </Button>
          </Row>
        </>
      ) : isPending ? (
        <StatusText>Loading subscriptions…</StatusText>
      ) : error !== null && error !== undefined ? (
        <CalendarAccessError error={error} onRetry={onRetry} />
      ) : (
        <Row justify="end">
          <Button disabled={isRotating} onClick={onCreateOrRotate}>
            {isRotating ? "Creating…" : "Create subscriptions"}
          </Button>
        </Row>
      )}
    </Stack>
  );
}

/**
 * The Connect Calendar dialog. Uncontrolled it brings its own button; the
 * calendar's ⋯ menu opens it through `open` instead.
 */
export function CalendarConnectDialog({
  open: controlledOpen,
  onOpenChange: onControlledOpenChange,
  target,
  includeFeeds = true,
  includeGoogleCalendars = true,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  target?: MemberTarget;
  includeFeeds?: boolean;
  includeGoogleCalendars?: boolean;
} = {}) {
  const isOther = Boolean(target && !target.isSelf);
  const memberInput =
    isOther && target ? { member: target.shortcode } : undefined;
  const [uncontrolledOpen, setOpen] = useState(false);
  const controlled = controlledOpen !== undefined;
  const open = controlled ? controlledOpen : uncontrolledOpen;
  const credential = useQuery({
    ...calendar.getCredential.queryOptions(memberInput),
    enabled: open && (!isOther || target?.userId !== null),
  });
  const feed = useQuery({
    ...calendar.getFeed.queryOptions(),
    enabled: open && includeFeeds,
  });
  const inspection = useQuery({
    ...calendar.inspectFeed.queryOptions(),
    enabled: open,
  });
  const rotateCredential = useActionMutation({
    mutationFn: calendar.rotateCredential.mutationOptions,
    success:
      isOther && target
        ? `Calendar app password created for ${target.name}`
        : "Calendar app password created",
    error: "Calendar app password could not be updated. Try again.",
  });
  const revokeCredential = useActionMutation({
    mutationFn: calendar.revokeCredential.mutationOptions,
    success:
      isOther && target
        ? `Calendar app access revoked for ${target.name}`
        : "Calendar app access revoked",
    error: "Calendar app access could not be revoked. Try again.",
  });
  const hadFeed = (feed.data?.token ?? null) !== null;
  const rotateFeed = useActionMutation({
    mutationFn: calendar.rotateFeed.mutationOptions,
    success: hadFeed
      ? "Calendar feed URLs regenerated"
      : "Calendar feed created",
    error: "Calendar subscriptions could not be updated. Try again.",
  });
  const [issued, setIssued] = useState<CalendarRotateCredential | null>(null);
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);
  const issuanceEpoch = useRef(0);
  const wasOpenRef = useRef(open);
  const resetCredentialMutationsRef = useRef(() => {});
  resetCredentialMutationsRef.current = () => {
    rotateCredential.reset();
    revokeCredential.reset();
  };
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (wasOpen && !open) {
      issuanceEpoch.current += 1;
      setIssued(null);
      resetCredentialMutationsRef.current();
    }
  }, [open]);
  const onOpenChange = (nextOpen: boolean) => {
    if (controlled) onControlledOpenChange?.(nextOpen);
    else setOpen(nextOpen);
  };
  const issuePassword = async () => {
    const epoch = issuanceEpoch.current + 1;
    issuanceEpoch.current = epoch;
    const nextIssued = await rotateCredential.mutateAsync(memberInput);
    if (issuanceEpoch.current === epoch) setIssued(nextIssued);
  };

  if (isOther && target && !target.userId) {
    return <UnlinkedMemberNotice member={target} />;
  }

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title={
        isOther && target
          ? `Connect Calendar (${target.name})`
          : "Connect Calendar"
      }
      description={
        includeFeeds
          ? "Import Google calendars or subscribe to Cubby from another calendar app."
          : `Manage ${target?.name ?? "your"} CalDAV app password and Google calendars.`
      }
      trigger={
        controlled ? undefined : (
          <DialogTrigger
            render={
              <Button variant="outline" size="xs" className="text-xs">
                <SyncIcon className="size-3" aria-hidden />
                {includeFeeds ? "Connect Calendar" : "Manage CalDAV & Google"}
              </Button>
            }
          />
        )
      }
    >
      {open && includeGoogleCalendars && (
        <section
          aria-labelledby={`connect-google-calendars-${target?.shortcode ?? "self"}`}
          className="mb-4 border-b pb-4"
        >
          <h2
            id={`connect-google-calendars-${target?.shortcode ?? "self"}`}
            className="mb-2 text-sm font-semibold"
          >
            Google calendars
          </h2>
          <GoogleCalendarPicker
            callbackURL="/calendar"
            compact
            showGrant={!isOther}
            member={target?.shortcode}
            memberName={isOther ? target?.name : undefined}
          />
        </section>
      )}
      <h2 className="mb-2 text-sm font-semibold">
        {includeFeeds ? "Subscribe to Cubby" : "CalDAV app password"}
      </h2>
      {credential.error ? (
        <CalendarAccessError
          error={credential.error}
          onRetry={() => void credential.refetch()}
        />
      ) : (
        <Stack gap="lg">
          <CalendarAppPasswordSection
            credential={credential.data}
            issued={issued}
            isRotating={rotateCredential.isPending}
            isRevoking={revokeCredential.isPending}
            // SILENT: `useActionMutation` already toasts the failure; the
            // dialog stays open for a retry.
            onRotate={() => void issuePassword().catch(() => undefined)}
            // SILENT: `useActionMutation` already toasts the failure.
            onRevoke={() =>
              void revokeCredential
                .mutateAsync(memberInput)
                .then(() => {
                  setIssued(null);
                  void credential.refetch();
                })
                .catch(() => undefined)
            }
          />
          <CalendarConnectionStatus
            caldav={inspection.data?.caldav}
            error={inspection.error}
            isPending={inspection.isPending}
          />
          {includeFeeds && (
            <CalendarSubscriptionSection
              token={rotatedToken ?? feed.data?.token ?? null}
              isPending={feed.isPending}
              error={feed.error}
              isRotating={rotateFeed.isPending}
              // SILENT: `useActionMutation` already toasts the failure.
              onCreateOrRotate={() =>
                void rotateFeed
                  .mutateAsync(undefined)
                  .then((data) => setRotatedToken(data.token))
                  .catch(() => undefined)
              }
              onRetry={() => void feed.refetch()}
            />
          )}
        </Stack>
      )}
    </Overlay>
  );
}

/** Household-wide read-only webcal subscriptions (shared across members). */
export function HouseholdCalendarFeedsDialog() {
  const [open, setOpen] = useState(false);
  const feed = useQuery({
    ...calendar.getFeed.queryOptions(),
    enabled: open,
  });
  const hadFeed = (feed.data?.token ?? null) !== null;
  const rotateFeed = useActionMutation({
    mutationFn: calendar.rotateFeed.mutationOptions,
    success: hadFeed
      ? "Calendar feed URLs regenerated"
      : "Calendar feed created",
    error: "Calendar subscriptions could not be updated. Try again.",
  });
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);

  return (
    <Row align="center" justify="between" gap="sm" wrap>
      <Description size="xs">
        Read-only webcal subscriptions for meals, tasks, outings and garden
        dates. Shared across the household.
      </Description>
      <Overlay
        open={open}
        onOpenChange={setOpen}
        title="Household calendar feeds"
        description="Subscribe from Calendar.app or another calendar client."
        trigger={
          <DialogTrigger
            render={
              <Button variant="outline" size="xs" className="text-xs">
                <SyncIcon className="size-3" aria-hidden />
                Manage feeds
              </Button>
            }
          />
        }
      >
        <CalendarSubscriptionSection
          token={rotatedToken ?? feed.data?.token ?? null}
          isPending={feed.isPending}
          error={feed.error}
          isRotating={rotateFeed.isPending}
          // SILENT: `useActionMutation` already toasts the failure.
          onCreateOrRotate={() =>
            void rotateFeed
              .mutateAsync(undefined)
              .then((data) => setRotatedToken(data.token))
              .catch(() => undefined)
          }
          onRetry={() => void feed.refetch()}
        />
      </Overlay>
    </Row>
  );
}
