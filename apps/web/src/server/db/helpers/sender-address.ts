import { SENDER_ADDRESS_SQL } from "@cubby/schemas/vendor-import-fields";
import { sql, type SQLWrapper } from "drizzle-orm";

/** `senderAddress` for a stored From header, as `Email_sender_address_idx` holds it. */
export const senderAddressSql = (sender: SQLWrapper) =>
  sql<
    string | null
  >`${sql.raw(SENDER_ADDRESS_SQL[0])}${sender}${sql.raw(SENDER_ADDRESS_SQL[1])}`;

/** Host part of an already-normalized `senderAddressSql` value, or `NULL`. */
export const senderAddressHostSql = (address: SQLWrapper) =>
  sql<string | null>`nullif(split_part(${address}, '@', 2), '')`;

/** Host part of a stored From header, derived through `senderAddressSql`. */
export const senderHostSql = (sender: SQLWrapper) =>
  senderAddressHostSql(senderAddressSql(sender));
