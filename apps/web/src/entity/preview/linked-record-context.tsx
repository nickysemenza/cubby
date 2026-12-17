import { createContext, type ReactNode, useContext } from "react";

/** How the record under a link relates to the surface that links it. */
export interface LinkedRecord {
  /** The relationship as that surface names it ("Vendor", "Expenses"). */
  relationship: string;
  /** Facts about the link itself, such as this record's share. */
  facts?: (id: string) => readonly { label: string; value: ReactNode }[];
}

const LinkedRecordContext = createContext<LinkedRecord | null>(null);
export const LinkedRecordProvider = LinkedRecordContext.Provider;
export const useLinkedRecord = () => useContext(LinkedRecordContext);

/** A linked preview answers "why is this here" before it describes the record. */
export function LinkedRecordLead({
  id,
  linked,
}: {
  id: string;
  linked: LinkedRecord;
}) {
  const facts = [
    { label: "Relationship", value: linked.relationship },
    ...(linked.facts?.(id) ?? []),
  ];
  return (
    <dl
      data-linked-record=""
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs"
    >
      {facts.map((fact) => (
        <div key={fact.label} className="contents">
          <dt className="text-muted-foreground">{fact.label}</dt>
          <dd className="min-w-0 text-right font-medium break-words text-foreground tabular-nums">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
