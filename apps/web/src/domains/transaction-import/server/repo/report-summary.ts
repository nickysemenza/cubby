import type { ReportBlock } from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { financialTransactionCoverage } from "@cubby/schemas/purchase-evidence-policy";
import { sourceTransactionRecordMatchState } from "@cubby/schemas/source-transaction-record";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { financialTransactionBookingSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { sourceTransactionRecordScaffold } from "~/domains/transaction-import/server/repo/entity-repositories";
import { sourceObservations } from "~/domains/transaction-import/server/repo/source-observation-state";
import {
  CHARGE_STATE,
  chargeKeyOf,
} from "~/domains/transaction-import/server/repo/statement-charge";
import { sourceTransactionRecordRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.sourceTransactionRecord.gen";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { transactionImportRecord } from "~/server/db/retained-tables";
import { controlOptionLabel } from "~/server/generic/entity-report/repo/finance-section";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const BOOKING_LABELS = {
  missing: "Unbooked",
  partial: "Partly booked",
  recorded: "Booked",
  not_applicable: "No expense needed",
  unclassified: "Not sorted yet",
} satisfies Record<
  z.infer<typeof financialTransactionCoverage.shape.booking>,
  string
>;

/** The counts worth reading: a zero says nothing happened, so it is left out. */
const counted = (
  title: string,
  figures: readonly { label: string; icon: string; value: number }[],
): ReportBlock[] => {
  const some = figures.filter(({ value }) => value > 0);
  return some.length === 0
    ? []
    : [
        {
          kind: "stats",
          title,
          figures: some.map((figure) => ({ ...figure, format: "count" })),
        },
      ];
};

export async function importReconciliationSummary(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const storedImportId = await resolveOrThrow(db, "transactionImport", code);
  const importId = parseShortcodeFor("transactionImport", code);
  const counts = await Promise.all(
    sourceTransactionRecordMatchState.options.map(async (state) => {
      const result = await sourceTransactionRecordScaffold.read(db, {
        filters: { importId: [importId], matchState: [state] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 1 },
        projection: selectedListProjection(
          sourceTransactionRecordRepositoryReadSchema,
          ["id"],
        ),
        readIntent: "count",
      });
      return { state, count: z.number().parse(result.count) };
    }),
  );
  // Charge state includes observations outside this collection; IN counts each
  // accepted transaction once even when several retained observations support it.
  const bookingResult = await unwrapDb(db).execute(
    sql`
    SELECT coverage.booking, count(*)::int AS count
    FROM (
      SELECT ${financialTransactionBookingSql("ft")} AS booking
      FROM "FinancialTransaction" ft
      WHERE ${notDeleted("ft")} AND ft.shortcode IN (
        SELECT cs.shortcode
        FROM ${transactionImportRecord} member
        JOIN ${sourceObservations} r ON r.id = member."statementRowId" AND ${notDeleted("r")}
        JOIN ${CHARGE_STATE} cs ON cs.source = r.source AND cs."chargeKey" = ${chargeKeyOf("r")}
        WHERE member."importId" = ${storedImportId}::uuid
          AND NOT cs.ignored AND NOT cs.superseded AND cs.shortcode IS NOT NULL
      )
    ) coverage
    GROUP BY coverage.booking
  `,
    "objects",
  );
  const bookingCounts = z
    .array(
      z.object({
        booking: financialTransactionCoverage.shape.booking,
        count: z.coerce.number().int().nonnegative(),
      }),
    )
    .parse(bookingResult);
  const heldHistory = await unwrapDb(db).execute<{
    historical: number;
    neverMatched: number;
  }>(
    sql`
    SELECT count(*) FILTER (WHERE cardinality(r."historicalTransactionIds") > 0)::int AS historical,
      count(*) FILTER (WHERE cardinality(r."historicalTransactionIds") = 0)::int AS "neverMatched"
    FROM ${transactionImportRecord} member JOIN ${sourceObservations} r ON r.id=member."statementRowId"
    WHERE member."importId"=${storedImportId}::uuid AND ${notDeleted("r")} AND r."matchState"=${sourceTransactionRecordMatchState.enum.held}`,
    "objects",
  );
  const figures = [
    ...counts.map(({ state, count }) => ({
      label: controlOptionLabel("sourceTransactionRecord", "matchState", state),
      icon: "financialTransaction",
      value: count,
    })),
    {
      label: "Held, matched before",
      icon: "history",
      value: heldHistory[0]?.historical ?? 0,
    },
    {
      label: "Held, never matched",
      icon: "waiting",
      value: heldHistory[0]?.neverMatched ?? 0,
    },
  ];
  const booking = financialTransactionCoverage.shape.booking.options.map(
    (state) => ({
      label: BOOKING_LABELS[state],
      icon: "account",
      value: bookingCounts.find((row) => row.booking === state)?.count ?? 0,
    }),
  );
  const [rows, booked] = [
    counted("Rows", figures),
    counted("Matched transactions", booking),
  ];
  if (rows.length === 0 && booked.length === 0)
    return [{ kind: "note", text: "No rows to reconcile." }];
  return [
    ...rows,
    ...booked,
    {
      kind: "records",
      disclosureLabel: "How these are counted",
      empty: "",
      rows: [
        {
          entity: null,
          id: null,
          key: "rows",
          title: "Rows",
          lines: [
            {
              text: "Each row is one line of the provider's file, so a charge the provider sent twice counts twice. Rows are not spending.",
              tone: "muted",
            },
          ],
          trailing: null,
        },
        ...(booked.length === 0
          ? []
          : [
              {
                entity: null,
                id: null,
                key: "booked",
                title: "Matched transactions",
                lines: [
                  {
                    text: "Each transaction counts once here, but two imports can share one, so don't add imports together. Booked means its purchases have priced expenses. It doesn't mean the amounts agree.",
                    tone: "muted" as const,
                  },
                ],
                trailing: null,
              },
            ]),
      ],
    },
  ];
}
