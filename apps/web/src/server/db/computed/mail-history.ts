import {
  BROAD_MAIL_DEFERRED_REASON,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { appSettings } from "~/server/db/retained-tables";
import { deferredHistoryStatuses } from "~/server/lib/mail-history";

export const MAIL_IMPORT_SETTINGS_ID = "00000000-0000-4000-8000-000000000078";

/** Single settings row for admission and live work reads. Missing settings mean off. */
export const historicalMailImportEnabledSql = () => sql<boolean>`EXISTS (
  SELECT 1 FROM ${appSettings} WHERE ${appSettings.id} = ${MAIL_IMPORT_SETTINGS_ID}
  AND ${appSettings.metadata}->>'historyEnabledAt' IS NOT NULL
)`;

export function historyDeferredEmailSql(alias = "Email") {
  const mail = sql.identifier(alias);
  return sql<boolean>`(${notDeleted(alias)}
    AND ${mail}.status = ANY(${textArrayParam(deferredHistoryStatuses)})
    AND ${mail}.classification IS NOT DISTINCT FROM ${mailboxClassification.enum.uncertain}
    AND ${mail}."classificationReason" IS NOT DISTINCT FROM ${BROAD_MAIL_DEFERRED_REASON})`;
}

export const historyHeldEmailSql = (alias = "Email") => sql<boolean>`
  (${historyDeferredEmailSql(alias)} AND NOT ${historicalMailImportEnabledSql()})`;
