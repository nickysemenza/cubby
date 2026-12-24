import { sql } from "drizzle-orm";

import { appSettings } from "~/server/db/retained-tables";

export const MAIL_IMPORT_SETTINGS_ID = "00000000-0000-4000-8000-000000000078";

/** Single settings row for admission and live work reads. Missing settings mean off. */
export const historicalMailImportEnabledSql = () => sql<boolean>`EXISTS (
  SELECT 1 FROM ${appSettings} WHERE ${appSettings.id} = ${MAIL_IMPORT_SETTINGS_ID}
  AND ${appSettings.metadata}->>'historyEnabledAt' IS NOT NULL
)`;
