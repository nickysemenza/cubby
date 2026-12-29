/**
 * The repository boundary for immutable evidence observations (ADR 0036).
 * Direct transactional domain modules write domain tables under `withMoneyLock`,
 * so the ADR 0029 reconciler-owned-column lock is retired while insert-only
 * guards on evidence observation tables remain enforced.
 */

import { AsyncLocalStorage } from "node:async_hooks";

class OwnedColumnWriteError extends Error {
  override name = "OwnedColumnWriteError";
}

const decisionScopeRekeyScope = new AsyncLocalStorage<boolean>();
const DECISION_REKEY_COLUMNS = new Set([
  "subject",
  "other",
  "slot",
  "field",
  "proposalHash",
  "value",
]);

/** Narrowly permits Vendor-merge order scope rekeying on `Decision` rows. */
export function withDecisionScopeRekey<T>(fn: () => Promise<T>): Promise<T> {
  return decisionScopeRekeyScope.run(true, fn);
}

type SqlToken =
  | { kind: "word"; value: string; quoted: boolean }
  | { kind: "punct"; value: string }
  | { kind: "other" };

const tableId = (schema: string | null, table: string) =>
  schema ? `${schema}.${table}` : table;

/** Lex only. The write guard uses the full input and no token budget. */
export function tokenizeSql(sql: string, maxTokens = Infinity) {
  const tokens: SqlToken[] = [];
  // Postgres accepts non-ASCII characters in identifiers and dollar tags.
  const word = /[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/uy;
  const dollarTag =
    /\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/uy;
  const literal =
    /(?:\$[0-9]+|0[xXbBoO][0-9a-fA-F_]+|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9_]+)?)/uy;
  const lineEnd = /[\r\n]/gu;
  let index = 0;
  let complete = true;
  let escapeContinuation = false;
  while (index < sql.length && tokens.length < maxTokens) {
    const char = sql[index]!;
    const prefixedString = sql[index + 1] === "'" && /[ebxn]/iu.test(char);
    if (/[ \t\r\n\f\v]/u.test(char)) {
      index++;
    } else if (sql.startsWith("--", index)) {
      lineEnd.lastIndex = index + 2;
      index = lineEnd.exec(sql)?.index ?? sql.length;
    } else if (sql.startsWith("/*", index)) {
      let depth = 1;
      index += 2;
      while (index < sql.length && depth) {
        if (sql.startsWith("/*", index)) {
          depth++;
          index += 2;
        } else if (sql.startsWith("*/", index)) {
          depth--;
          index += 2;
        } else index++;
      }
      complete &&= depth === 0;
    } else if (char === "'" || char === '"' || prefixedString) {
      const escaped: boolean = prefixedString
        ? char === "e" || char === "E"
        : char === "'" && escapeContinuation;
      escapeContinuation = escaped;
      if (prefixedString) index++;
      const quote = sql[index]!;
      const start = ++index;
      while (index < sql.length) {
        if (escaped && sql[index] === "\\") index += 2;
        else if (sql[index] !== quote) {
          // Ordinary strings depend on standard_conforming_strings here.
          if (quote === "'" && sql[index] === "\\" && sql[index + 1] === "'")
            complete = false;
          index++;
        } else if (sql[index + 1] === quote) index += 2;
        else break;
      }
      complete &&= index < sql.length;
      tokens.push(
        quote === '"'
          ? {
              kind: "word",
              quoted: true,
              value: sql.slice(start, index).replaceAll('""', '"'),
            }
          : { kind: "other" },
      );
      index++;
    } else {
      escapeContinuation = false;
      word.lastIndex = literal.lastIndex = dollarTag.lastIndex = index;
      const name = word.exec(sql)?.[0];
      if (name) {
        index += name.length;
        tokens.push({ kind: "word", value: name, quoted: false });
        continue;
      }
      const value = literal.exec(sql)?.[0];
      if (value) {
        index += value.length;
        tokens.push({ kind: "other" });
        continue;
      }
      if (char === "$") {
        const tag = dollarTag.exec(sql)?.[0];
        const end = tag ? sql.indexOf(tag, index + tag.length) : -1;
        complete &&= end !== -1;
        index = tag ? (end === -1 ? sql.length : end + tag.length) : index + 1;
        tokens.push({ kind: "other" });
        continue;
      }
      tokens.push(
        "(),;.=:[]<>+-*/%!~^|&".includes(char)
          ? { kind: "punct", value: char }
          : { kind: "other" },
      );
      index++;
    }
  }
  return { tokens, complete: complete && index >= sql.length };
}

const isKeyword = (token: SqlToken | undefined, keyword: string) =>
  token?.kind === "word" &&
  !token.quoted &&
  token.value.toLowerCase() === keyword;
const isPunct = (token: SqlToken | undefined, value: string) =>
  token?.kind === "punct" && token.value === value;
/** Postgres folds an unquoted identifier to lower case. */
const identifier = (token: SqlToken) =>
  token.kind === "word"
    ? token.quoted
      ? token.value
      : token.value.toLowerCase()
    : null;

/** A table reference at `start`: its id and the index after it. */
function tableRef(
  tokens: SqlToken[],
  start: number,
): { id: string; next: number } | null {
  const first = tokens[start];
  if (!first || first.kind !== "word") return null;
  if (isPunct(tokens[start + 1], ".") && tokens[start + 2]?.kind === "word")
    return {
      id: tableId(identifier(first), identifier(tokens[start + 2]!)!),
      next: start + 3,
    };
  return { id: identifier(first)!, next: start + 1 };
}

const SET_END = new Set(["where", "from", "returning", "on"]);

/** The columns a `SET` list assigns, from the token after `SET`. */
function assigned(tokens: SqlToken[], start: number): string[] {
  const columns: string[] = [];
  let depth = 0;
  let expectColumn = true;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (depth === 0 && expectColumn) {
      expectColumn = false;
      if (isPunct(token, "(")) {
        for (
          index++;
          index < tokens.length && !isPunct(tokens[index], ")");
          index++
        ) {
          const name = identifier(tokens[index]!);
          if (name) columns.push(name);
        }
        continue;
      }
      const name = identifier(token);
      if (name) columns.push(name);
      continue;
    }
    if (isPunct(token, "(")) depth++;
    else if (isPunct(token, ")")) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && isPunct(token, ",")) expectColumn = true;
    else if (depth === 0 && isPunct(token, ";")) break;
    else if (
      depth === 0 &&
      token.kind === "word" &&
      !token.quoted &&
      SET_END.has(token.value.toLowerCase())
    )
      break;
  }
  return columns;
}

/** Columns updated by `UPDATE` or `INSERT ... ON CONFLICT DO UPDATE SET`. */
function updatedObservationColumns(sql: string): Map<string, Set<string>> {
  const { tokens } = tokenizeSql(sql);
  const written = new Map<string, Set<string>>();
  const add = (table: string, columns: readonly string[]) => {
    const set = written.get(table) ?? new Set<string>();
    for (const column of columns) set.add(column);
    written.set(table, set);
  };
  for (let index = 0; index < tokens.length; index++) {
    if (
      isKeyword(tokens[index], "insert") &&
      isKeyword(tokens[index + 1], "into")
    ) {
      const ref = tableRef(tokens, index + 2);
      if (ref) {
        let depth = 0;
        for (let at = ref.next; at < tokens.length; at++) {
          if (isPunct(tokens[at], "(")) depth++;
          else if (isPunct(tokens[at], ")")) {
            if (!depth) break;
            depth--;
          } else if (!depth && isPunct(tokens[at], ";")) break;
          else if (
            !depth &&
            isKeyword(tokens[at], "do") &&
            isKeyword(tokens[at + 1], "update") &&
            isKeyword(tokens[at + 2], "set")
          ) {
            add(ref.id, assigned(tokens, at + 3));
            break;
          }
        }
      }
    }
    if (isKeyword(tokens[index], "update")) {
      let at = index + 1;
      if (isKeyword(tokens[at], "only")) at++;
      const ref = tableRef(tokens, at);
      if (!ref) continue;
      at = ref.next;
      if (isKeyword(tokens[at], "as")) at++;
      if (tokens[at]?.kind === "word" && !isKeyword(tokens[at], "set")) at++;
      if (isKeyword(tokens[at], "set")) add(ref.id, assigned(tokens, at + 1));
    }
  }
  return written;
}

/**
 * Refuse statements that mutate insert-only evidence observation columns.
 * Direct domain writes to `Purchase`, `Expense`, `FinancialTransaction`,
 * `LedgerTransfer`, `Shipment`, and `Email` state columns are allowed (ADR 0036).
 */
export async function guardOwnedWrites(
  sql: string,
  _params: readonly unknown[] = [],
): Promise<void> {
  if (!/\b(?:update|insert)\b/iu.test(sql)) return;
  for (const [table, columns] of updatedObservationColumns(sql)) {
    const bareTable = table.replace(/^public\./u, "");
    const observations = EVIDENCE_OBSERVATIONS.get(bareTable);
    if (
      bareTable === "Decision" &&
      decisionScopeRekeyScope.getStore() === true &&
      [...columns].every((column) => DECISION_REKEY_COLUMNS.has(column))
    ) {
      continue;
    }
    if (
      observations &&
      [...columns].some(
        (column) =>
          column !== "factKeys" &&
          (observations === "*" || observations.includes(column)),
      )
    )
      throw new OwnedColumnWriteError(
        `Evidence observations are insert-only: ${table}. Append a corrected observation instead.`,
      );
  }
}

/** Observation columns; attribution, acceptance, processing and lifecycle remain state. */
const EVIDENCE_OBSERVATIONS = new Map<string, readonly string[] | "*">(
  Object.entries({
    // `raw` is a retention-stripable diagnostic payload (only image features read it);
    // the structured answer and its provenance remain insert-only.
    Answer: [
      "inputHash",
      "feature",
      "producer",
      "promptVersion",
      "output",
      "model",
      "tier",
      "costMicros",
      "createdAt",
    ],
    Decision: "*",
    PhotoInventoryEvidence: "*",
    ImageEvidence: "*",
    SourceTransactionRecord: [
      "factFingerprint",
      "batchId",
      "source",
      "rowPosition",
      "providerTransactionId",
      "providerAccountId",
      "providerData",
      "accountDescriptor",
      "statementDate",
      "amount",
      "providerAmount",
      "merchant",
      "rawDescription",
      "sourceCategory",
      "providerStatus",
      "providerNotes",
      "identityKind",
      "identityScope",
      "providerIdentity",
      "physicalImportId",
      "physicalPosition",
      "createdAt",
    ],
    Email: [
      "provider",
      "mailboxId",
      "messageId",
      "sender",
      "subject",
      "receivedAt",
      "threadId",
      "checksum",
      "createdAt",
    ],
  }),
);
