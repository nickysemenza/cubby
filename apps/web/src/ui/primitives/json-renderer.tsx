import type { JSX } from "react";
import { z } from "zod";

import { Disclosure } from "~/ui/surfaces/disclosure";

const jsonValue = z.json();
type JsonValue = z.infer<typeof jsonValue>;

function JsonNode({
  value,
  name,
  expanded = false,
}: {
  value: JsonValue;
  name: string;
  expanded?: boolean;
}) {
  if (value === null || typeof value !== "object") {
    return (
      <div className="flex gap-2">
        <span className="text-muted-foreground">{name}:</span>
        <code className="break-all whitespace-pre-wrap">
          {JSON.stringify(value)}
        </code>
      </div>
    );
  }
  const entries = Object.entries(value);
  const noun = Array.isArray(value) ? "items" : "fields";
  return (
    <Disclosure
      trace
      summary={`${name} · ${entries.length} ${noun}`}
      defaultOpen={expanded}
    >
      <div className="border-l border-border pl-2">
        {entries.map(([key, child]) => (
          <JsonNode key={key} name={key} value={child} />
        ))}
      </div>
    </Disclosure>
  );
}

const JsonRenderer = ({
  input,
  pretty = false,
}: {
  input: unknown;
  pretty?: boolean;
}): JSX.Element => {
  const plain = JSON.stringify(input, null, 2);
  // Serialization preserves the existing Date/undefined handling of raw
  // diagnostics before the expandable viewer validates its JSON-only input.
  const parsed =
    pretty && plain !== undefined
      ? jsonValue.safeParse(JSON.parse(plain))
      : null;
  return parsed?.success ? (
    <div className="max-w-full overflow-auto font-mono text-2xs">
      <JsonNode name="JSON" value={parsed.data} expanded />
    </div>
  ) : (
    <pre className="overflow-auto rounded-well border border-border bg-well p-2 font-mono text-2xs">
      {plain}
    </pre>
  );
};

export default JsonRenderer;
