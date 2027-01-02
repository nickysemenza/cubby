import type { sourceTransactionRecord } from "~/server/db/schema";

export type OccurrenceIdentity = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  | "id"
  | "source"
  | "identityKind"
  | "identityScope"
  | "providerIdentity"
  | "physicalImportId"
  | "physicalPosition"
>;

/** A provider namespace or an immutable statement positions the two events independently. */
export function independentBankOccurrences(
  a: OccurrenceIdentity,
  b: OccurrenceIdentity,
): boolean {
  return (
    a.id !== b.id &&
    a.source === b.source &&
    ((a.identityKind === "provider" &&
      b.identityKind === "provider" &&
      a.identityScope === b.identityScope &&
      a.providerIdentity !== null &&
      b.providerIdentity !== null &&
      a.providerIdentity !== b.providerIdentity) ||
      (a.identityKind === "positioned" &&
        b.identityKind === "positioned" &&
        a.physicalImportId !== null &&
        a.physicalImportId === b.physicalImportId &&
        a.physicalPosition !== null &&
        b.physicalPosition !== null &&
        a.physicalPosition !== b.physicalPosition))
  );
}

type BankEventSide = {
  event: OccurrenceIdentity;
  head:
    | Pick<
        typeof sourceTransactionRecord.$inferSelect,
        "batchId" | "accountDescriptor" | "providerStatus" | "deletedAt"
      >
    | undefined;
};

/**
 * Two live posted statement events that cannot be one charge: a provider
 * namespace or an immutable statement positions them apart, or one export
 * lists both as separate rows under the same account. A renamed or respelled
 * account within one export keeps its descriptors distinct, so it stays a
 * possible re-export.
 */
export function independentBankEvents(
  left: BankEventSide,
  right: BankEventSide,
): boolean {
  const a = left.head;
  const b = right.head;
  if (
    !a ||
    !b ||
    a.deletedAt ||
    b.deletedAt ||
    a.providerStatus === "pending" ||
    b.providerStatus === "pending"
  )
    return false;
  const legacyVsPositioned =
    (left.event.identityKind === "legacy" &&
      right.event.identityKind === "positioned") ||
    (left.event.identityKind === "positioned" &&
      right.event.identityKind === "legacy");
  return (
    independentBankOccurrences(left.event, right.event) ||
    (!legacyVsPositioned &&
      left.event.id !== right.event.id &&
      left.event.source === right.event.source &&
      a.batchId === b.batchId &&
      a.accountDescriptor.trim().length > 0 &&
      a.accountDescriptor === b.accountDescriptor)
  );
}
