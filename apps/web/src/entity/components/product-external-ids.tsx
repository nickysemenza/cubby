import {
  groupIdentifiers,
  presentIdentifier,
  type PresentedIdentifier,
} from "@cubby/schemas/external-id";

import { wasm } from "~/lib/wasm";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";

export function ProductExternalIds({
  identifiers,
}: {
  identifiers: readonly PresentedIdentifier[];
}) {
  return (
    <span className="inline-flex flex-col gap-1 text-xs">
      {groupIdentifiers(identifiers).map((group) => (
        <span
          key={JSON.stringify([group[0]?.source, group[0]?.kind])}
          className="inline-flex flex-col gap-1"
        >
          {group.map((identifier) => {
            const shown = presentIdentifier(
              identifier,
              (gtin) => wasm.isbn_from_gtin(gtin)?.isbn13 ?? null,
            );
            const content = (
              <span className="break-all">
                {identifier.source} · {shown.label}:{" "}
                <span className="font-mono tabular-nums">{shown.value}</span>
                {shown.canonical && (
                  <span>
                    {" "}
                    (GTIN:{" "}
                    <span className="font-mono tabular-nums">
                      {shown.canonical}
                    </span>
                    )
                  </span>
                )}
                {shown.role && (
                  <span className="text-muted-foreground"> · {shown.role}</span>
                )}
              </span>
            );
            const key = JSON.stringify([
              identifier.source,
              identifier.kind,
              identifier.externalId,
            ]);
            return shown.url ? (
              <a
                key={key}
                href={shown.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-link underline-offset-2 hover:underline"
              >
                {content}
                <ExternalLinkIcon
                  aria-hidden="true"
                  className="ml-1 inline size-3 shrink-0 align-[-0.125em]"
                />
                <span className="sr-only"> (opens in new tab)</span>
              </a>
            ) : (
              <span key={key}>{content}</span>
            );
          })}
        </span>
      ))}
    </span>
  );
}
