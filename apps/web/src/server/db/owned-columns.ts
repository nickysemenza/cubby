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

export type SqlToken =
  | { kind: "word"; value: string; quoted: boolean }
  | { kind: "punct"; value: string }
  | { kind: "param"; index: number }
  | { kind: "other" };

const tableId = (schema: string | null, table: string) =>
  schema ? `${schema}.${table}` : table;

/** Identifiers, keywords and punctuation; literals and comments are skipped. */
export function tokenizeSql(
  sql: string,
  maxChars = sql.length,
  maxTokens = Infinity,
): SqlToken[] {
  const tokens: SqlToken[] = [];
  const input = maxChars < sql.length ? sql.slice(0, maxChars) : sql;
  const limit = input.length;
  const skipString = (start: number, backslash: boolean) => {
    for (let i = start + 1; i < limit; i++) {
      if (backslash && input[i] === "\\") i++;
      else if (input[i] === "'") {
        if (input[i + 1] === "'") i++;
        else return i + 1;
      }
    }
    return limit;
  };
  for (let index = 0; index < limit && tokens.length < maxTokens;) {
    const char = input[index]!;
    if (/\s/u.test(char)) index++;
    else if (input.startsWith("--", index)) {
      const end = input.indexOf("\n", index);
      index = end === -1 ? limit : end;
    } else if (input.startsWith("/*", index)) {
      const end = input.indexOf("*/", index + 2);
      index = end === -1 ? limit : end + 2;
    } else if (char === "'") {
      index = skipString(index, false);
      tokens.push({ kind: "other" });
    } else if (char === '"') {
      let end = index + 1;
      let value = "";
      for (; end < limit; end++) {
        if (input[end] === '"') {
          if (input[end + 1] === '"') {
            value += '"';
            end++;
            continue;
          }
          break;
        }
        value += input[end];
      }
      tokens.push({ kind: "word", value, quoted: true });
      index = end + 1;
    } else if (/[A-Za-z_]/u.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_$]*/u.exec(input.slice(index));
      if (!match) {
        index++;
        continue;
      }
      const word = match[0];
      const after = index + word.length;
      if (/^[ebxn]$/iu.test(word) && input[after] === "'") {
        index = skipString(after, word === "E" || word === "e");
        tokens.push({ kind: "other" });
      } else {
        tokens.push({ kind: "word", value: word, quoted: false });
        index = after;
      }
    } else if (char === "$" && /\d/u.test(input[index + 1] ?? "")) {
      const match = /^\$(\d+)/u.exec(input.slice(index));
      if (!match) {
        tokens.push({ kind: "other" });
        index++;
        continue;
      }
      tokens.push({ kind: "param", index: Number(match[1]) - 1 });
      index += match[0].length;
    } else if (char === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(
        input.slice(index, index + 64),
      )?.[0];
      const end = tag ? input.indexOf(tag, index + tag.length) : -1;
      index = tag ? (end === -1 ? limit : end + tag.length) : index + 1;
      tokens.push({ kind: "other" });
    } else if (/\d/u.test(char)) {
      const match =
        /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?[\d_]+)?)/u.exec(
          input.slice(index),
        );
      tokens.push({ kind: "other" });
      index += match ? match[0].length : 1;
    } else if ("(),;.=:".includes(char)) {
      tokens.push({ kind: "punct", value: char });
      index++;
    } else {
      tokens.push({ kind: "other" });
      index++;
    }
  }
  return tokens;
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
  const tokens = tokenizeSql(sql);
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
