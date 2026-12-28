import type { AnyColumn, SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import { outer } from "~/server/db/helpers/related";

/**
 * What members call an `ExternalSource`. A source registers with its slug for
 * a label, so until someone names it the slug's own words stand in:
 * `sample-bank` reads "Sample bank".
 */
export const externalSourceLabelSql = (slug: AnyColumn): SQL<string> =>
  sql<string>`(
    SELECT CASE
      WHEN source."label" <> source."slug" THEN source."label"
      ELSE upper(left(source."slug", 1)) || replace(substr(source."slug", 2), '-', ' ')
    END
    FROM "ExternalSource" source
    WHERE source."slug" = ${outer(slug)}
  )`;
