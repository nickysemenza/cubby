import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
} from "@cubby/schemas/email-fields";
import { parseEntityId, type EmailId } from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision, runOperation, run as runTable } from "~/server/db/schema";
import {
  mailOutcomeOfEmailSql,
  storedMailOutcome,
} from "~/server/domains/purchase-import/repo/mail-outcome/outcome";
import { recordSubject } from "~/server/kernel/api";

/** Outcome and link state are one publication from emailState. */
const emailSnapshotOutcomeSql = sql<string | null>`
  ${emailReadSnapshot.relationshipFacts} #>> '{outcome,outcome}'
`;

export const emailImportOutcomeSql = (): SQL<string | null> => sql`(
  SELECT ${emailSnapshotOutcomeSql} FROM ${emailReadSnapshot} WHERE ${emailReadSnapshot.entityId} = "Email".id
)`;

export async function loadEmailImportOutcomes(
  db: RepositoryQueryInput,
  rows: readonly { id: string; accepted?: boolean | null }[],
): Promise<Map<string, EmailImportOutcomeDetail>> {
  if (!rows.length) return new Map();
  const snapshots = await repositoryQueries(db)
    .select()
    .from(emailReadSnapshot)
    .where(
      inArray(
        emailReadSnapshot.entityId,
        rows.map((row) => parseEntityId("email", row.id)),
      ),
    );
  return new Map(
    snapshots.flatMap((snapshot) => {
      const parsed = emailImportOutcomeDetail.safeParse(
        snapshot.relationshipFacts?.outcome,
      );
      return parsed.success ? [[snapshot.entityId, parsed.data] as const] : [];
    }),
  );
}

type OrderedMailOutcome = {
  checksum: string;
  judgment: unknown;
  purpose: string;
  timestampMicros: string;
  /** Opaque link between one Run receipt and its root decision projection. */
  actKey?: string;
  tiePriority: number;
  receiptId: string;
};

const mailOutcomeProjectionValue = z.object({
  mailOutcomeProjection: z.object({
    actKey: z.string().regex(/^[a-f0-9]{64}$/u),
    judgment: mailImportOutcome,
  }),
});

const compareMailOutcomes = (a: OrderedMailOutcome, b: OrderedMailOutcome) => {
  const leftAt = BigInt(a.timestampMicros);
  const rightAt = BigInt(b.timestampMicros);
  if (leftAt !== rightAt) return leftAt > rightAt ? -1 : 1;
  return (
    a.tiePriority - b.tiePriority || b.receiptId.localeCompare(a.receiptId)
  );
};

function orderMailOutcomeHistory<T extends OrderedMailOutcome>(
  entries: readonly T[],
): T[] {
  const ordered = [...entries].sort(compareMailOutcomes);
  const receiptKeys = new Set(
    ordered
      .filter((entry) => entry.tiePriority === 0 && entry.actKey)
      .map((entry) => entry.actKey),
  );
  return ordered.filter((entry) => {
    return (
      entry.tiePriority === 0 || !entry.actKey || !receiptKeys.has(entry.actKey)
    );
  });
}

export async function mailOutcomeHistory(db: Database, emailId: EmailId) {
  const q = repositoryQueries(db);
  const [rows, explicitRows] = await Promise.all([
    q
      .select({
        id: runOperation.id,
        result: runOperation.result,
        purpose: runTable.purpose,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${runOperation.completedAt}) * 1000000)::bigint, 0)::text
        `,
      })
      .from(runOperation)
      .innerJoin(runTable, eq(runTable.id, runOperation.runId))
      .where(
        and(
          mailOutcomeOfEmailSql(emailId),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(desc(runOperation.completedAt), desc(runOperation.id)),
    q
      .select({
        id: decision.id,
        value: decision.value,
        field: decision.field,
        at: decision.at,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${decision.at}) * 1000000)::bigint, 0)::text
        `,
        kind: decision.kind,
        actorKind: decision.actorKind,
      })
      .from(decision)
      .where(
        and(
          eq(decision.subject, recordSubject("email", emailId)),
          eq(decision.channel, decisionChannel.enum.assignment),
          sql`${decision.field} LIKE 'outcome:%'`,
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id)),
  ]);
  const receipts = (
    await Promise.all(
      rows.map(async (row) => {
        const parsed = storedMailOutcome.safeParse(row.result);
        return parsed.success
          ? [
              {
                checksum: parsed.data.mailOutcome.checksum,
                judgment: parsed.data.mailOutcome.judgment,
                producer: parsed.data.mailOutcome.producer,
                purpose: row.purpose,
                timestampMicros: row.timestampMicros,
                actKey: await sha256Hex(parsed.data.mailOutcome.id),
                tiePriority: 0,
                receiptId: row.id,
              },
            ]
          : [];
      }),
    )
  ).flat();
  const explicit = explicitRows.flatMap((row) => {
    const projection = mailOutcomeProjectionValue.safeParse(row.value);
    const judgment = mailImportOutcome.safeParse(
      projection.success
        ? projection.data.mailOutcomeProjection.judgment
        : row.value,
    );
    const checksum = row.field?.startsWith("outcome:")
      ? row.field.slice("outcome:".length)
      : null;
    return row.kind === "set" && checksum && judgment.success
      ? [
          {
            checksum,
            judgment: judgment.data,
            producer:
              row.actorKind === "member"
                ? { kind: "member" }
                : row.actorKind === "agent"
                  ? { kind: "agent" }
                  : null,
            purpose: "member_decision",
            timestampMicros: row.timestampMicros,
            actKey: projection.success
              ? projection.data.mailOutcomeProjection.actKey
              : undefined,
            tiePriority: 1,
            receiptId: `decision:${row.id}`,
          },
        ]
      : [];
  });
  // Pair only a root projection with its explicit Run act key. Repeated
  // identical judgments from later Runs remain separate history entries.
  return orderMailOutcomeHistory([...receipts, ...explicit]);
}
