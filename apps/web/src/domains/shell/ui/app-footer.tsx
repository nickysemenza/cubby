import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { commitUrl, REPOSITORY_URL } from "@cubby/schemas/values/repository";
import { cn } from "cn";
import type { RefObject } from "react";

import type { BuildMetadata } from "~/lib/build-metadata";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatBuildDate } from "~/lib/date-format";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Row } from "~/ui/surfaces/row";

function knownCommit(metadata: BuildMetadata) {
  const commit = metadata.fullCommit ?? metadata.commit;
  return commit === "unknown" ? null : commit;
}

export function SidebarBuildPopover({
  metadata,
  expanded,
  anchor,
}: {
  metadata: BuildMetadata;
  expanded: boolean;
  anchor: RefObject<HTMLDivElement | null>;
}) {
  const commit = knownCommit(metadata);
  const shortCommit = metadata.commit.slice(0, 7);
  const buildDate = metadata.date && formatBuildDate(metadata.date);
  const linkClass =
    "inline-flex items-center gap-1 rounded-well text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary";

  return (
    <Popover>
      <PopoverTrigger
        render={<Button type="button" variant="ghost" size="sm" />}
        aria-label={`Build details for ${metadata.branch}@${shortCommit}`}
        title={`Build · ${metadata.branch}@${shortCommit}`}
        data-testid="build-metadata"
        className={cn(
          "size-7 gap-1 px-[3px] text-muted-foreground hover:text-primary",
          expanded && "lg:w-auto",
        )}
      >
        <GraphIcon aria-hidden className="size-4" />
        {expanded && (
          <span className="hidden font-mono text-[11px] lg:inline">
            {shortCommit}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        anchor={anchor}
        side="top"
        sideOffset={9}
        align="start"
        alignOffset={3}
        className="max-h-(--available-height) w-[266px] gap-0 overflow-y-auto rounded-[10px] p-3.5"
      >
        <div className="mb-[3px] flex items-center justify-between">
          <PopoverTitle className="text-[15px]">Cubby build</PopoverTitle>
          <PopoverPrimitive.Close
            render={<Button variant="ghost" size="icon" />}
            aria-label="Close build details"
            className="size-7 text-muted-foreground"
          >
            <CloseIcon aria-hidden className="size-3.5" />
          </PopoverPrimitive.Close>
        </div>
        <dl>
          <div className="flex items-center justify-between gap-2 border-b border-border py-1.5">
            <dt className="text-muted-foreground">Branch</dt>
            <dd className="min-w-0 text-right font-mono text-xs wrap-anywhere">
              {metadata.branch}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 border-b border-border py-1.5">
            <dt className="text-muted-foreground">Commit</dt>
            <dd className="font-mono text-xs">
              {commit ? (
                <a
                  href={commitUrl(commit)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={linkClass}
                >
                  {shortCommit}
                  <OpenIcon aria-hidden className="size-3" />
                </a>
              ) : (
                shortCommit
              )}
            </dd>
          </div>
          {buildDate && (
            <div className="flex items-center justify-between gap-2 border-b border-border py-1.5">
              <dt className="text-muted-foreground">Built</dt>
              <dd>{buildDate}</dd>
            </div>
          )}
        </dl>
        {commit && (
          <Button
            type="button"
            variant="ghost"
            className="min-h-8 w-full justify-start gap-2 px-[9px]"
            onClick={() => void copyTextWithToast(commit, "Copied commit SHA")}
          >
            <CopyIcon aria-hidden className="size-4" />
            {commit.length === 40
              ? "Copy full commit SHA"
              : "Copy short commit SHA"}
          </Button>
        )}
        <a
          href={REPOSITORY_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open repository on GitHub"
          className={cn(linkClass, "px-[9px] py-[5px]")}
        >
          Open repository <OpenIcon aria-hidden className="size-3.5" />
        </a>
        {import.meta.env.DEV && (
          <a
            href="/cdn-cgi/local/explorer"
            target="_blank"
            rel="noopener noreferrer"
            className={cn(linkClass, "px-[9px] py-[5px]")}
          >
            Local Explorer <OpenIcon aria-hidden className="size-3.5" />
          </a>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function AppFooter({ metadata }: { metadata: BuildMetadata }) {
  const commit = knownCommit(metadata);
  const buildDate = metadata.date && formatBuildDate(metadata.date);
  return (
    <footer className="safe-bottom border-t border-hairline-soft print:hidden">
      <Row
        align="center"
        justify="between"
        gap="sm"
        className="mx-auto w-full max-w-7xl px-4 py-1.5 font-mono text-2xs text-muted-foreground md:px-6"
      >
        <Row align="center" gap="sm">
          <span data-testid="build-metadata">
            {buildDate && `${buildDate} · `}
            <span>{metadata.branch}</span>@
            {commit ? (
              <a
                href={commitUrl(commit)}
                target="_blank"
                rel="noopener noreferrer"
                title={`View ${metadata.branch}@${metadata.commit} on GitHub`}
                className="inline-flex min-h-11 items-center px-1 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:min-h-0 sm:px-0"
              >
                {metadata.commit}
              </a>
            ) : (
              <span>{metadata.commit}</span>
            )}
          </span>
          {/* Production bundles omit Local Explorer, enforced by check-client-bundle.ts. */}
          {import.meta.env.DEV && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/40">
                ·
              </span>
              <a
                href="/cdn-cgi/local/explorer"
                target="_blank"
                rel="noopener noreferrer"
                title="Open the Cloudflare Local Explorer"
                className="inline-flex min-h-11 items-center px-1 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:min-h-0 sm:px-0"
              >
                Local Explorer
              </a>
            </>
          )}
        </Row>
        <Row align="center" gap="sm">
          <a
            href={REPOSITORY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="-m-2 inline-flex min-h-11 min-w-11 items-center justify-center p-2 text-muted-foreground transition-colors hover:text-foreground sm:m-0 sm:min-h-0 sm:min-w-0 sm:p-0"
            aria-label="GitHub repository"
          >
            <GraphIcon className="size-3.5" />
          </a>
        </Row>
      </Row>
    </footer>
  );
}
