import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** A calendar day as a title or search result prints it: "Dec 19, 2026". */
export const calendarDaySql = (day: SQLWrapper): SQL<string> =>
  sql<string>`to_char(${day}, 'FMMon FMDD, YYYY')`;
