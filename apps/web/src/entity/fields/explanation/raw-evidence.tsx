import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useId, useMemo, useState } from "react";

import { copyTextWithToast } from "~/lib/clipboard";
import { useCopiedFlag } from "~/lib/hooks/use-copied-flag";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Disclosure } from "~/ui/surfaces/disclosure";

type Line = { path: string; value: string };

/** One `path: value` line per leaf, so a match keeps its place in the read. */
function evidenceLines(value: unknown, path = ""): Line[] {
  if (value === null || typeof value !== "object")
    return [{ path, value: JSON.stringify(value) ?? "undefined" }];
  const entries = Object.entries(value);
  if (entries.length === 0)
    return [{ path, value: Array.isArray(value) ? "[]" : "{}" }];
  return entries.flatMap(([key, child]) =>
    evidenceLines(child, path ? `${path}.${key}` : key),
  );
}

export function RawEvidence({ input }: { input: unknown }) {
  return (
    <Disclosure trace summary="Raw evidence and check identifiers">
      <RawEvidenceBody input={input} />
    </Disclosure>
  );
}

function RawEvidenceBody({ input }: { input: unknown }) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [copiedJson, setCopiedJson] = useCopiedFlag();
  const [copiedMatches, setCopiedMatches] = useCopiedFlag();
  const plain = useMemo(() => JSON.stringify(input, null, 2), [input]);
  const lines = useMemo(() => evidenceLines(JSON.parse(plain)), [plain]);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? lines.filter((line) =>
        `${line.path}: ${line.value}`.toLowerCase().includes(needle),
      )
    : null;
  const matchedText = matches
    ? matches.map((line) => `${line.path}: ${line.value}`).join("\n")
    : "";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={searchId} className="sr-only">
          Search raw evidence
        </label>
        <Input
          id={searchId}
          type="search"
          value={query}
          placeholder="Search raw evidence"
          className="h-7 min-w-0 flex-1 basis-32 text-xs"
          onChange={(event) => setQuery(event.target.value)}
        />
        {matches !== null ? (
          <Button
            size="xs"
            variant="outline"
            disabled={matches.length === 0}
            onClick={async () => {
              if (
                await copyTextWithToast(matchedText, "Copied matching evidence")
              )
                setCopiedMatches(true);
            }}
          >
            {copiedMatches ? "Copied" : SHARED_COPY.rawEvidence.copyMatches}
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="outline"
          onClick={async () => {
            if (await copyTextWithToast(plain, "Copied raw evidence JSON"))
              setCopiedJson(true);
          }}
        >
          {copiedJson ? "Copied" : SHARED_COPY.rawEvidence.copyJson}
        </Button>
      </div>
      <output className="sr-only">
        {matches ? `${matches.length} matching lines` : ""}
      </output>
      <pre
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A scrolling region needs keyboard focus to scroll.
        tabIndex={0}
        aria-label="Raw evidence"
        className="max-h-64 max-w-full overflow-auto font-mono text-2xs break-all whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {matches === null
          ? plain
          : matches.length > 0
            ? matchedText
            : "No matching evidence."}
      </pre>
    </div>
  );
}
