import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { senderAddress } from "~/lib/vendor/domains";

import { getDb } from "./core";
import { senderAddressHostSql, senderAddressSql } from "./sender-address";

const SENT = "someone@attacker.example";

describe("sender address", () => {
  const ctx = withTestDb();

  // TypeScript and SQL must read the same address and host from every header.
  it.each([
    [SENT, SENT],
    [` ${SENT} `, SENT],
    [`<${SENT}>`, SENT],
    [`Someone <Someone@Attacker.Example> `, SENT],
    [`"orders@store.example" <${SENT}>`, SENT],
    [`"<orders@store.example>" <${SENT}>`, SENT],
    [`<orders@store.example> <${SENT}>`, SENT],
    [`"a \\" <orders@store.example>" <${SENT}>`, SENT],
    [`"orders@store.example <" <${SENT}>`, SENT],
    [`"> <orders@store.example" <${SENT}>`, SENT],
    // No single address: name none, so nothing is attributed to a store.
    [`"<orders@store.example>"@attacker.example`, null],
    [`${SENT} (<orders@store.example>)`, null],
    [`${SENT} orders@store.example`, null],
    [`<${SENT}>, orders@store.example`, null],
    [`<${SENT} orders@store.example>`, null],
    [`${SENT} <orders@store.example`, null],
    ["Someone", null],
    ["", null],
    [null, null],
  ])("reads %j as %j", async (header, expected) => {
    const expectedHost = expected
      ? expected.slice(expected.indexOf("@") + 1)
      : null;
    const { rows } = await getDb(ctx.db).execute<{
      address: string | null;
      host: string | null;
    }>(
      sql`SELECT ${senderAddressSql(sql`${header}::text`)} AS address, ${senderAddressHostSql(senderAddressSql(sql`${header}::text`))} AS host`,
    );
    const tsAddress = senderAddress(header);
    expect({
      typescript: tsAddress,
      sql: rows[0]?.address,
      tsHost: tsAddress ? tsAddress.slice(tsAddress.indexOf("@") + 1) : null,
      sqlHost: rows[0]?.host,
    }).toEqual({
      typescript: expected,
      sql: expected,
      tsHost: expectedHost,
      sqlHost: expectedHost,
    });
  });
});
