import type { Entity } from "@cubby/schemas/entity-core";
import { buildStoredRecord } from "@cubby/schemas/stored-record";

export function StoredRecordPanel({
  entity,
  record,
}: {
  entity: Entity;
  record: Readonly<Record<string, unknown>>;
}) {
  const { fields, omitted } = buildStoredRecord(entity, record);

  return (
    <div className="min-w-0 space-y-3">
      <p className="text-sm text-muted-foreground">
        Exactly what is saved, with IDs. An empty value is <code>null</code>,
        never 0.
      </p>
      {omitted.length > 0 ? (
        <p className="text-sm text-muted-foreground">
          Raw JSON omitted for{" "}
          {omitted.map(({ field }, index) => (
            <span key={field}>
              {index > 0 ? ", " : null}
              <code>{field}</code>
            </span>
          ))}
          .
        </p>
      ) : null}
      <section
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A scrolling region needs keyboard focus to scroll.
        tabIndex={0}
        aria-label="Stored record JSON"
        className="max-h-96 overflow-auto rounded-md bg-well p-3 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <pre className="font-mono text-xs/relaxed">
          {JSON.stringify(fields, null, 2)}
        </pre>
      </section>
    </div>
  );
}
