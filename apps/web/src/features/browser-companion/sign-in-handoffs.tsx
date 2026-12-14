import type { BrowserHandoff } from "@cubby/schemas/browser-companion";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { ActionFailureNotice } from "~/ui/primitives/load-failure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  HANDOFF_TARGET_LABELS,
  handoffNeedsSignIn,
  handoffReason,
  safeResumeUrl,
  useResumeBrowserHandoff,
} from "./browser-companion-data";

/**
 * Background work that stopped for the member: a store wants a sign-in or a
 * check only a person can pass, or the page didn't match the order Cubby
 * expected. Cubby keeps at most one per account; Resume lets the extension
 * try again once the member has dealt with it.
 */
export function SignInHandoffList({
  handoffs,
}: {
  handoffs: readonly BrowserHandoff[];
}) {
  const resume = useResumeBrowserHandoff();
  const now = useDisplayNow();
  if (handoffs.length === 0) return null;
  return (
    <Stack gap="xs">
      <ul
        aria-label="Sign-in handoffs"
        className="flex flex-col divide-y divide-border"
      >
        {handoffs.map((handoff) => {
          const url = safeResumeUrl(handoff.resumeUrl);
          const store = handoff.vendorName ?? "A store";
          return (
            <li
              key={handoff.id}
              aria-label={`${store} handoff`}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <Stack gap="tight" className="min-w-0">
                <Row align="center" gap="snug" wrap>
                  {handoff.vendorAccountId ? (
                    <EntityRefLink
                      entity="vendorAccount"
                      id={handoff.vendorAccountId}
                      name={handoff.accountLabel ?? handoff.vendorName}
                    />
                  ) : (
                    <span className="text-sm">{store}</span>
                  )}
                  <Badge variant="warning" size="sm">
                    {handoffReason(handoff)}
                  </Badge>
                </Row>
                <span className="text-xs text-muted-foreground">
                  {HANDOFF_TARGET_LABELS[handoff.targetKind]} · paused{" "}
                  {now === undefined
                    ? formatInstant(handoff.createdAt, "monthDayTime")
                    : formatRelative(handoff.createdAt, now)}
                </span>
              </Stack>
              <Row align="center" gap="sm">
                {url ? (
                  <ExternalLinkText href={url} className="text-sm">
                    {handoffNeedsSignIn(handoff)
                      ? "Open sign-in page"
                      : "Open page"}
                  </ExternalLinkText>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Resume ${store}`}
                  disabled={
                    resume.isPending &&
                    resume.variables?.coordinationId === handoff.id
                  }
                  onClick={() => resume.mutate({ coordinationId: handoff.id })}
                >
                  Resume
                </Button>
              </Row>
            </li>
          );
        })}
      </ul>
      {resume.isError ? (
        <ActionFailureNotice title="Couldn't resume" error={resume.error} />
      ) : null}
    </Stack>
  );
}
