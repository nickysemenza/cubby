import { getErrorMessage } from "@cubby/shared";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { SignInIcon } from "@phosphor-icons/react/dist/csr/SignIn";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { WifiSlashIcon } from "@phosphor-icons/react/dist/csr/WifiSlash";
import * as Sentry from "@sentry/tanstackstart-react";
import {
  type ErrorComponentProps,
  Link,
  useRouter,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";

import {
  isReportableAssetFailure,
  isStaleAssetError,
  isStaleAssetRecovering,
  recoverFromStaleAsset,
} from "~/lib/deploy-recovery";
import { sentryEventUrl } from "~/lib/error-diagnostics";
import {
  getAppErrorDetails,
  isSupersededViewTransitionError,
  type UnparsedError,
} from "~/lib/error-utils";
import { OperationError } from "~/lib/operation-error";
import { ErrorDetails } from "~/ui/primitives/error-details";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { Button } from "~/ui/primitives/button";

type ErrorCategory =
  | "auth"
  | "notFound"
  | "validation"
  | "network"
  | "staleBuild"
  | "navigation"
  | "generic";

const FRIENDLY_MESSAGES = {
  auth: "You need to sign in to view this page",
  notFound: "The item you're looking for doesn't exist or has been deleted",
  validation: "The request contained invalid data",
  network: "Unable to connect to the server. Please check your connection.",
  staleBuild:
    "Cubby couldn't load this version of the page. Reload to update the app.",
  navigation: "Navigation was interrupted. Reload the app to continue.",
  generic: "Something went wrong",
} satisfies Record<ErrorCategory, string>;

const categorizeError = (
  code: string | undefined,
  reason: string | undefined,
  message: string,
  error: UnparsedError,
): ErrorCategory => {
  if (code === "UNAUTHORIZED" || reason === "UNAUTHORIZED") {
    return "auth";
  }

  if (
    code === "NOT_FOUND" ||
    reason?.includes("NOT_FOUND") ||
    message.toLowerCase().includes("not found")
  ) {
    return "notFound";
  }

  if (code === "BAD_REQUEST" || code === "PARSE_ERROR") {
    return "validation";
  }

  if (isStaleAssetError(error)) return "staleBuild";
  if (isSupersededViewTransitionError(error)) return "navigation";

  if (
    message.toLowerCase().includes("network") ||
    message.toLowerCase().includes("fetch") ||
    message.toLowerCase().includes("connection")
  ) {
    return "network";
  }

  return "generic";
};

const getIcon = (category: ErrorCategory) => {
  switch (category) {
    case "network":
      return <WifiSlashIcon className="size-12 text-muted-foreground" />;
    case "notFound":
      return <WarningCircleIcon className="size-12 text-muted-foreground" />;
    default:
      return <WarningCircleIcon className="size-12 text-destructive" />;
  }
};

/**
 * Shared error component for route-level errors.
 * Use as `errorComponent` in route definitions.
 */
export function RouteErrorComponent({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const [sentryEventId, setSentryEventId] = useState<string>();
  const [updating, setUpdating] = useState(false);

  const { code, reason, message, diagnostics } = getAppErrorDetails(error);
  const rawMessage = getErrorMessage(error);
  const category = categorizeError(code, reason, rawMessage, error);
  const friendlyMessage = FRIENDLY_MESSAGES[category];
  const requestId =
    error instanceof OperationError ? error.requestId : undefined;

  useEffect(() => {
    if (error instanceof OperationError || diagnostics?.origin === "server")
      return;
    if (category === "staleBuild") {
      // A missing build asset after a deploy reloads once onto the new
      // release; only a failure that survives that reload is reported.
      const decision = recoverFromStaleAsset(error);
      setUpdating(isStaleAssetRecovering(decision));
      if (!isReportableAssetFailure(decision)) return;
    }
    if (
      category === "generic" ||
      category === "network" ||
      category === "staleBuild"
    ) {
      const eventId = Sentry.captureException(
        error,
        requestId ? { tags: { request_id: requestId } } : undefined,
      );
      setSentryEventId(eventId);
    }
  }, [error, category, requestId, diagnostics?.origin]);

  const stack = error instanceof Error ? error.stack : undefined;

  return (
    <div className="flex min-h-[400px] flex-col items-center justify-center space-y-4 p-6">
      {getIcon(category)}

      <h2 className="text-xl font-semibold">
        {category === "notFound"
          ? "Not found"
          : updating
            ? "Updating Cubby"
            : category === "staleBuild"
              ? "App update required"
              : "Something went wrong"}
      </h2>

      <p className="max-w-md text-center text-muted-foreground">
        {updating
          ? "A new version of Cubby is available. Reloading…"
          : diagnostics
            ? message
            : friendlyMessage}
      </p>

      {category === "auth" && (
        <Button
          variant="default"
          render={
            <Link to="/auth/$authView" params={{ authView: "sign-in" }} />
          }
          nativeButton={false}
        >
          <SignInIcon className="mr-2 size-4" />
          Sign in
        </Button>
      )}

      {category !== "auth" && (
        <Row gap="sm" className="flex-wrap justify-center">
          <Button
            variant="outline"
            onClick={() => {
              if (category === "staleBuild" || category === "navigation") {
                window.location.reload();
              } else {
                reset?.();
                void router.invalidate();
              }
            }}
          >
            <ArrowClockwiseIcon className="mr-2 size-4" />
            {category === "staleBuild" || category === "navigation"
              ? "Reload app"
              : "Try again"}
          </Button>
          <Button variant="ghost" render={<Link to="/" />} nativeButton={false}>
            Go home
          </Button>
        </Row>
      )}

      <ErrorDetails error={error} />
      {!diagnostics && (
        <Disclosure trace summary="Technical details">
          <Stack
            gap="sm"
            className="w-[min(60rem,calc(100vw-2rem))] border border-[var(--border)] bg-muted/50 p-4 text-left font-mono text-sm leading-6 break-words"
          >
            {code && (
              <div>
                <span className="text-muted-foreground">Code: </span>
                <span className="text-foreground">{code}</span>
              </div>
            )}
            {reason && (
              <div>
                <span className="text-muted-foreground">Reason: </span>
                <span className="text-foreground">{reason}</span>
              </div>
            )}
            <div>
              <span className="text-muted-foreground">Message: </span>
              <span className="text-foreground">{message || rawMessage}</span>
            </div>
            {requestId && (
              <div>
                <span className="text-muted-foreground">Request ID: </span>
                <span className="text-foreground">{requestId}</span>
              </div>
            )}
            {sentryEventId && (
              <div>
                <span className="text-muted-foreground">Sentry: </span>
                <a
                  href={sentryEventUrl(sentryEventId)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-link hover:opacity-80 underline underline-offset-2"
                >
                  View event {sentryEventId}
                </a>
              </div>
            )}
            {stack && (
              <Disclosure trace summary="Stack trace" className="mt-2">
                <pre className="max-h-96 overflow-auto text-xs whitespace-pre-wrap text-muted-foreground">
                  {stack}
                </pre>
              </Disclosure>
            )}
          </Stack>
        </Disclosure>
      )}
    </div>
  );
}
