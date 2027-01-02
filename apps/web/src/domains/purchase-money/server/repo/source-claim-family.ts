import type { UserId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  type RepositoryQueryClient as DrizzleClient,
  type RepositoryQueryTransaction as DrizzleTransaction,
} from "~/server/db/repository-access.boundary";
import {
  importSourceClaim,
  importSourceOrder,
  ledgerParty,
  entityIdentity,
  purchase,
} from "~/server/db/retained-tables";

type Reader = Pick<DrizzleClient, "select">;
type FamilyIdentity = Pick<
  typeof importSourceClaim.$inferSelect,
  "ledgerPartyId" | "kind" | "externalKey"
>;
type Claim = typeof importSourceClaim.$inferSelect;
type Family = { root: Claim; members: Claim[] };
type ReadOptions = { lock?: "update" | "share"; writable?: boolean };
type SourceOrder = typeof importSourceOrder.$inferSelect;
/**
 * An order association bound to a live Purchase. Deleting the Purchase leaves
 * the row as Email history with a null link: it neither fences replay nor
 * resolves as the family's order, so the same order can import again.
 */
export type LiveSourceOrder = SourceOrder & {
  purchaseId: NonNullable<SourceOrder["purchaseId"]>;
};
export const isLiveSourceOrder = (row: SourceOrder): row is LiveSourceOrder =>
  row.purchaseId !== null;

function assertWritableIdentity(input: FamilyIdentity) {
  if (
    (input.kind === "mail_message" || input.kind === "mail_attachment") &&
    /^gmail:[^:]+:order:/u.test(input.externalKey)
  )
    throw new Error(
      "Historical Gmail per-order keys are read-only; verify the canonical original source identity.",
    );
}

export async function readOwnedSourceOrder(
  db: Reader,
  sourceOrderId: string,
  userId: UserId,
) {
  const [row] = await db
    .select({ association: importSourceOrder, claim: importSourceClaim })
    .from(importSourceOrder)
    .innerJoin(
      importSourceClaim,
      eq(importSourceClaim.id, importSourceOrder.sourceClaimId),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, importSourceClaim.ledgerPartyId),
        eq(ledgerParty.userId, userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(importSourceOrder.id, sourceOrderId));
  return row;
}

export async function readImportSourceClaimFamily(
  db: Reader,
  input: FamilyIdentity,
  options: ReadOptions = {},
): Promise<Family | null> {
  if (options.writable) assertWritableIdentity(input);
  const [selected] = await db
    .select()
    .from(importSourceClaim)
    .where(
      and(
        eq(importSourceClaim.ledgerPartyId, input.ledgerPartyId),
        eq(importSourceClaim.kind, input.kind),
        eq(importSourceClaim.externalKey, input.externalKey),
      ),
    )
    .limit(1);
  if (!selected) return null;
  if (options.writable && selected.canonicalClaimId !== null)
    throw new Error(
      "Historical source aliases are read-only; use the canonical source identity.",
    );
  const rootId = selected.canonicalClaimId ?? selected.id;
  const rootQuery = db
    .select()
    .from(importSourceClaim)
    .where(eq(importSourceClaim.id, rootId));
  const [root] = options.lock
    ? await rootQuery.for(options.lock)
    : await rootQuery;
  if (
    !root ||
    root.canonicalClaimId !== null ||
    root.ledgerPartyId !== input.ledgerPartyId ||
    root.kind !== input.kind
  )
    throw new Error("Source claim family has an invalid canonical owner.");
  const membersQuery = db
    .select()
    .from(importSourceClaim)
    .where(
      or(
        eq(importSourceClaim.id, root.id),
        eq(importSourceClaim.canonicalClaimId, root.id),
      ),
    )
    .orderBy(asc(importSourceClaim.id));
  const members = options.lock
    ? await membersQuery.for(options.lock)
    : await membersQuery;
  if (
    !members.some((member) => member.id === selected.id) ||
    members.some(
      (member) =>
        member.ledgerPartyId !== root.ledgerPartyId ||
        member.kind !== root.kind,
    )
  )
    throw new Error(
      "Source claim family crosses member ownership or source kind.",
    );
  return { root, members };
}

/** Current raw-source bytes belong to the root; historical aliases retain their own history. */
export async function lockImportSourceClaimFamily(
  tx: Pick<DrizzleTransaction, "select" | "insert" | "update">,
  input: Pick<
    typeof importSourceClaim.$inferInsert,
    | "ledgerPartyId"
    | "kind"
    | "externalKey"
    | "checksum"
    | "vendorAccountId"
    | "firstRunId"
    | "lastRunId"
  >,
) {
  let family = await readImportSourceClaimFamily(tx, input, {
    lock: "update",
    writable: true,
  });
  if (!family) {
    await tx
      .insert(importSourceClaim)
      .values(input)
      .onConflictDoNothing({
        target: [
          importSourceClaim.ledgerPartyId,
          importSourceClaim.kind,
          importSourceClaim.externalKey,
        ],
      });
    family = await readImportSourceClaimFamily(tx, input, {
      lock: "update",
      writable: true,
    });
  }
  if (!family)
    throw new Error("Canonical import source claim was not persisted.");
  if (family.root.checksum !== input.checksum) {
    await tx
      .update(importSourceClaim)
      .set({ checksum: input.checksum, updatedAt: new Date() })
      .where(eq(importSourceClaim.id, family.root.id));
    family.root.checksum = input.checksum;
  }
  return family;
}

/** A family's live order associations, oldest first; detached history is excluded. */
async function readLiveFamilyOrders(
  db: Reader,
  family: Family,
  options: {
    orderKey?: SourceOrder["orderKey"];
    limit: number;
    lock?: ReadOptions["lock"];
  },
) {
  const query = db
    .select()
    .from(importSourceOrder)
    .where(
      and(
        inArray(
          importSourceOrder.sourceClaimId,
          family.members.map((member) => member.id),
        ),
        options.orderKey === undefined
          ? undefined
          : eq(importSourceOrder.orderKey, options.orderKey),
        isNotNull(importSourceOrder.purchaseId),
      ),
    )
    .orderBy(asc(importSourceOrder.id))
    .limit(options.limit);
  // The SQL predicate selects; the guard only narrows the row type.
  return (options.lock ? await query.for(options.lock) : await query).filter(
    isLiveSourceOrder,
  );
}

/** Resolve one order across the family before replay or mutation; duplicates never choose an owner. */
export async function readSourceFamilyOrder(
  db: Reader,
  family: Family,
  orderKey: typeof importSourceOrder.$inferSelect.orderKey,
  lock?: ReadOptions["lock"],
) {
  const orders = await readLiveFamilyOrders(db, family, {
    orderKey,
    limit: 2,
    lock,
  });
  if (orders.length > 1)
    throw new Error(
      "Duplicate source family order associations require review.",
    );
  const association = orders[0];
  if (!association) return null;
  const claim = family.members.find(
    (member) => member.id === association.sourceClaimId,
  );
  if (!claim) throw new Error("Source family order owner is unavailable.");
  return { claim, association };
}

async function resolveSourceFamilyOrder(
  db: Reader,
  family: NonNullable<Awaited<ReturnType<typeof readImportSourceClaimFamily>>>,
  input: {
    orderKey: typeof importSourceOrder.$inferSelect.orderKey;
    vendorId?: import("@cubby/schemas/identifiers").VendorId;
  },
  options: ReadOptions = {},
) {
  const exact = await readSourceFamilyOrder(
    db,
    family,
    input.orderKey,
    options.lock,
  );
  if (exact || !input.vendorId) return exact;
  const association = await mergedVendorSourceOrder(
    db,
    family.members.map((row) => row.id),
    input.orderKey,
    input.vendorId,
    options.lock ?? "share",
  );
  if (!association) return null;
  const claim = family.members.find(
    (row) => row.id === association.sourceClaimId,
  );
  if (!claim) throw new Error("Source family order owner is unavailable.");
  return { claim, association };
}

export async function resolveImportSourceOrder(
  db: Reader,
  input: FamilyIdentity & {
    orderKey: typeof importSourceOrder.$inferSelect.orderKey;
    vendorId?: import("@cubby/schemas/identifiers").VendorId;
  },
  options: ReadOptions = {},
) {
  const family = await readImportSourceClaimFamily(db, input, options);
  if (!family) return null;
  return resolveSourceFamilyOrder(db, family, input, options);
}

/** Reuse a vendor's historical order key only through its durable merge identity. */
async function mergedVendorSourceOrder(
  tx: Reader,
  claimIds: readonly string[],
  orderKey: string,
  vendorId: typeof purchase.$inferSelect.vendorId,
  lock: "update" | "share" = "update",
) {
  const originalVendor = alias(entityIdentity, "source_order_original_vendor");
  const slashIndex = orderKey.indexOf("/");
  if (slashIndex === -1) return null;
  const suffix = orderKey.slice(slashIndex);
  const rows = await tx
    .select({ association: importSourceOrder })
    .from(importSourceOrder)
    .innerJoin(
      purchase,
      and(
        eq(purchase.id, importSourceOrder.purchaseId),
        eq(purchase.vendorId, vendorId),
        notDeleted(purchase),
      ),
    )
    .innerJoin(
      originalVendor,
      and(
        sql`${originalVendor.id}::text = split_part(${importSourceOrder.orderKey}, '/', 1)`,
        eq(originalVendor.kind, "vendor"),
        or(
          eq(originalVendor.id, vendorId),
          eq(originalVendor.mergedIntoId, vendorId),
        ),
      ),
    )
    .where(
      and(
        inArray(importSourceOrder.sourceClaimId, [...claimIds]),
        sql`substring(${importSourceOrder.orderKey} from position('/' in ${importSourceOrder.orderKey})) = ${suffix}`,
      ),
    )
    .orderBy(importSourceOrder.id)
    .limit(2)
    .for(lock, { of: [importSourceOrder, purchase] });
  if (rows.length > 1)
    throw new Error(
      "Ambiguous merged Vendor source order associations require explicit review.",
    );
  const [row] = rows;
  return row && isLiveSourceOrder(row.association) ? row.association : null;
}

/** Accepted captures advance the canonical cursor while aliases and original snapshots retain history. */
export async function recordRetainedImportAcceptance(
  tx: Pick<DrizzleTransaction, "select" | "update">,
  input: FamilyIdentity & {
    checksum: string;
    orderKey: string;
    vendorId: import("@cubby/schemas/identifiers").VendorId;
    purchaseId: LiveSourceOrder["purchaseId"];
    observationId: string;
    runId: typeof importSourceClaim.$inferSelect.lastRunId | null;
  },
) {
  const family = await readImportSourceClaimFamily(tx, input, {
    lock: "update",
    writable: true,
  });
  if (!family) return;
  const retained = await resolveSourceFamilyOrder(tx, family, input, {
    lock: "update",
    writable: true,
  });
  if (!retained) return;
  if (retained.association.purchaseId !== input.purchaseId)
    throw new Error(
      "Accepted source capture changed its retained Purchase identity",
    );
  if (
    family.root.checksum !== input.checksum ||
    (input.runId && family.root.lastRunId !== input.runId)
  )
    await tx
      .update(importSourceClaim)
      .set({
        checksum: input.checksum,
        lastRunId: input.runId ?? family.root.lastRunId,
        updatedAt: new Date(),
      })
      .where(eq(importSourceClaim.id, family.root.id));
  if (
    retained.association.checksum !== input.checksum ||
    retained.association.acceptedObservationId !== input.observationId
  )
    await tx
      .update(importSourceOrder)
      .set({
        checksum: input.checksum,
        acceptedObservationId: input.observationId,
      })
      .where(eq(importSourceOrder.id, retained.association.id));
}
