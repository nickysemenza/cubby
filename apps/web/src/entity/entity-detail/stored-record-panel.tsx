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
      <pre
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need focus to scroll the JSON.
        tabIndex={0}
        aria-label="Stored record"
        className="max-h-96 overflow-auto rounded-md bg-well p-3 font-mono text-xs/relaxed focus-visible:ring-2 focus-visible:ring-ring"
      >
        {JSON.stringify(fields, null, 2)}
      </pre>
    </div>
  );
}
