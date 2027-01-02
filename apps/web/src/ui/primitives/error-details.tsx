import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";
import { useState } from "react";
import { toast } from "sonner";

import { copyText } from "~/lib/clipboard";
import { getAppErrorDetails } from "~/lib/error-utils";
import { useCopiedFlag } from "~/lib/hooks/use-copied-flag";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Button } from "~/ui/primitives/button";

import { hasErrorDetails, showErrorToast } from "./error-toast";

export { showErrorToast };

function formatErrorReferences(error: unknown): string {
  const detail = getAppErrorDetails(error);
  const diagnostics = detail.diagnostics;
  const parts: string[] = [];
  if (diagnostics?.http?.status !== undefined) {
    parts.push(`HTTP ${diagnostics.http.status}`);
  }
  if (detail.code) parts.push(detail.code);
  if (detail.reason && detail.reason !== detail.code) {
    parts.push(detail.reason);
  }
  if (diagnostics?.sentryEventId) {
    parts.push(`Sentry ${diagnostics.sentryEventId}`);
  }
  if (diagnostics?.cfRayId) {
    parts.push(`CF Ray ${diagnostics.cfRayId}`);
  }
  if (detail.requestId) {
    parts.push(`Request ${detail.requestId}`);
  }
  return parts.join(" · ");
}

/** The inline disclosure and dialog supply their own borders, background, and scrolling. */
export function ErrorDetailsBody({ error }: { error: unknown }) {
  const [copied, setCopied] = useCopiedFlag(null);
  const detail = getAppErrorDetails(error);
  const diagnostics = detail.diagnostics;
  const occurrences = new Map<string, number>();
  const causes = diagnostics?.causes.map((cause) => {
    const kind = JSON.stringify([cause.name, cause.code, cause.status]);
    const occurrence = occurrences.get(kind) ?? 0;
    occurrences.set(kind, occurrence + 1);
    return { cause, path: `${kind}:${occurrence}` };
  });
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs break-words">
      {diagnostics && (
        <div className="font-mono">
          {[
            diagnostics.operation,
            diagnostics.entity,
            diagnostics.module,
            diagnostics.stage,
          ]
            .filter(Boolean)
            .join(" / ")}
        </div>
      )}
      {causes?.map(({ cause, path }) => (
        <div key={path} className="whitespace-pre-wrap">
          <span className="font-mono">
            {cause.name}
            {cause.code ? ` (${cause.code})` : ""}
            {cause.status ? ` [${cause.status}]` : ""}:{" "}
          </span>
          {cause.message}
          {cause.stack && (
            <pre className="mt-1 font-mono break-words whitespace-pre-wrap">
              {cause.stack}
            </pre>
          )}
        </div>
      ))}
      {diagnostics?.truncated && (
        <p>Repeated or cyclic causes are shown once.</p>
      )}
      {diagnostics?.http && (
        <pre className="font-mono break-words whitespace-pre-wrap">
          {JSON.stringify({ http: diagnostics.http }, null, 2)}
        </pre>
      )}
      {detail.requestId && (
        <div className="font-mono">Request ID: {detail.requestId}</div>
      )}
      {diagnostics?.sentryEventId && (
        <div className="font-mono">
          Sentry event: {diagnostics.sentryEventId}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {diagnostics?.sentryUrl && (
          <a
            className="relative inline-flex min-h-9 items-center gap-1 text-link underline [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
            href={diagnostics.sentryUrl}
            target="_blank"
            rel="noreferrer"
          >
            View in Sentry <ExternalLinkIcon className="size-3" />
          </a>
        )}
        {diagnostics?.cloudflareUrl && (
          <a
            className="relative inline-flex min-h-9 items-center gap-1 text-link underline [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
            href={diagnostics.cloudflareUrl}
            target="_blank"
            rel="noreferrer"
          >
            Open Workers Observability <ExternalLinkIcon className="size-3" />
          </a>
        )}
        <CopyDetailsButton
          detail={detail}
          copied={copied}
          onCopied={() => setCopied(true)}
          label="Copy details"
          variant="ghost"
          size="sm"
        />
      </div>
      {diagnostics?.cfRayId && (
        <p>
          Search Cloudflare for Ray ID{" "}
          <span className="font-mono">{diagnostics.cfRayId}</span>.
        </p>
      )}
    </div>
  );
}

function CopyDetailsButton({
  detail,
  copied,
  onCopied,
  label,
  variant,
  size,
  className,
}: {
  detail: unknown;
  copied: boolean;
  onCopied: () => void;
  label: string;
  variant: "ghost" | "link";
  size: "sm" | "xs";
  className?: string;
}) {
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      className={className}
      onClick={async () => {
        if (await copyText(JSON.stringify(detail, null, 2))) onCopied();
        else toast.error("Could not copy error details");
      }}
    >
      {copied ? (
        <CheckIcon aria-hidden className="size-3" />
      ) : (
        <CopyIcon aria-hidden className="size-3" />
      )}
      <span aria-live="polite">
        {copied ? SHARED_COPY.diagnostics.copied : label}
      </span>
    </Button>
  );
}

/**
 * Technical IDs and Details / Copy / Sentry actions matching Apple's
 * `DiagnosticMessage`. Summary and recovery stay in place while full details
 * expand below on demand.
 */
export function ErrorDetails({
  error,
  align = "start",
}: {
  error: unknown;
  align?: "start" | "center";
}) {
  const [copied, setCopied] = useCopiedFlag(null);
  const [expanded, setExpanded] = useState(false);
  const detail = getAppErrorDetails(error);
  const diagnostics = detail.diagnostics;
  const references = formatErrorReferences(error);
  const showDetails = hasErrorDetails(error);
  const centered = align === "center";

  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col gap-1",
        centered ? "items-center" : "items-start",
      )}
    >
      {references ? (
        <span className="max-w-full font-mono text-2xs break-words text-muted-foreground select-text">
          {references}
        </span>
      ) : null}
      <div
        className={cn(
          "flex flex-wrap items-center gap-3 text-xs",
          centered && "justify-center",
        )}
      >
        {showDetails ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0 text-xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {SHARED_COPY.diagnostics.details}
          </Button>
        ) : null}
        <CopyDetailsButton
          detail={detail}
          copied={copied}
          onCopied={() => setCopied(true)}
          label={SHARED_COPY.diagnostics.copy}
          variant="link"
          size="xs"
          className="h-auto px-0 text-xs"
        />
        {diagnostics?.sentryUrl ? (
          <a
            className="relative inline-flex items-center gap-1 text-xs font-medium text-link underline-offset-4 hover:underline [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
            href={diagnostics.sentryUrl}
            target="_blank"
            rel="noreferrer"
          >
            {SHARED_COPY.diagnostics.sentry}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </a>
        ) : null}
      </div>
      {showDetails && expanded ? (
        <div className="max-h-[60dvh] w-full overflow-y-auto rounded-well border border-border bg-muted/50 p-3 text-left text-foreground">
          <ErrorDetailsBody error={error} />
        </div>
      ) : null}
    </div>
  );
}
