/**
 * Contraction gate for Drizzle migrations (docs/runbooks/production-migrations.md).
 *
 * Deploy applies migrations before the new Worker serves, so the old Worker,
 * queue consumers and native clients briefly meet the new schema. A statement
 * that drops or renames a public table or column, or moves a table out of
 * `public`, breaks every one of them that still reads that shape. Each such
 * statement in a new migration must carry `-- cubby:contract <reason>` in its
 * leading comments: the author's record that the shape has no remaining
 * reader, or that the runbook's non-graceful default or staged sequence covers
 * it. The marker records a review; this check never infers compatibility.
 *
 * Tables the same migration creates (temporary copies, reshape scratch) are
 * exempt.
 *
 *   node apps/web/tooling/checks/migration-contraction.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = /^--[^\S\r\n]*cubby:contract[^\S\r\n]+[^\s]/mu;

export interface Contraction {
  migration: string;
  kind:
    | "drop table"
    | "drop column"
    | "rename table"
    | "rename column"
    | "move schema";
  table: string;
  statement: string;
}

interface Statement {
  /** SQL with comments and string literals blanked out. */
  code: string;
  comments: string;
  text: string;
}

/** Split on top-level `;`, honouring quotes, dollar quoting and comments. */
function statements(sql: string): Statement[] {
  const out: Statement[] = [];
  let code = "";
  let comments = "";
  let start = 0;
  let i = 0;
  const flush = (end: number) => {
    const text = sql.slice(start, end).trim();
    if (code.trim()) out.push({ code, comments, text });
    code = "";
    comments = "";
    start = end;
  };
  while (i < sql.length) {
    const rest = sql.slice(i);
    const dollarTag = /^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/u.exec(rest)?.[0];
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      if (!code.trim()) comments += `${sql.slice(i, stop)}\n`;
      code += " ";
      i = stop;
    } else if (rest.startsWith("/*")) {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      code += " ";
      i = stop;
    } else if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'"))
        j += sql[j] === "'" ? 2 : 1;
      code += "''";
      i = j + 1;
    } else if (sql[i] === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      code += sql.slice(i, stop);
      i = stop;
    } else if (dollarTag) {
      const end = sql.indexOf(dollarTag, i + dollarTag.length);
      // Function and DO bodies are opaque here, like the runner's lock scan.
      code += " $body$ ";
      i = end === -1 ? sql.length : end + dollarTag.length;
    } else if (sql[i] === ";") {
      i += 1;
      flush(i);
    } else {
      code += sql[i];
      i += 1;
    }
  }
  flush(sql.length);
  return out;
}

const NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const IDENT = String.raw`${NAME}(?:\s*\.\s*${NAME})?`;
const NAME_TOKEN = new RegExp(NAME, "gu");
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(${IDENT})`,
  "iu",
);

function tableParts(raw: string): string[] {
  return [...raw.matchAll(NAME_TOKEN)].map(([part]) =>
    part.startsWith('"')
      ? part.slice(1, -1).replaceAll('""', '"')
      : part.toLowerCase(),
  );
}

function tableKey(raw: string, temporary = false): string {
  const parts = tableParts(raw);
  if (parts.length === 1) parts.unshift(temporary ? "pg_temp" : "public");
  return JSON.stringify(parts);
}

function newlyCreatedTable(
  raw: string,
  created: Set<string>,
): string | undefined {
  if (tableParts(raw).length === 1) {
    const temporary = tableKey(raw, true);
    if (created.has(temporary)) return temporary;
  }
  const qualified = tableKey(raw);
  if (created.has(qualified)) return qualified;
  return undefined;
}

function contractionsIn(
  statement: Statement,
  created: Set<string>,
): Array<Pick<Contraction, "kind" | "table">> {
  const code = statement.code.replace(/\s+/gu, " ").trim();
  const found: Array<Pick<Contraction, "kind" | "table">> = [];
  const dropTable = new RegExp(
    String.raw`^DROP TABLE (?:IF EXISTS )?(.+?)(?: (?:CASCADE|RESTRICT))?$`,
    "iu",
  ).exec(code);
  if (dropTable) {
    const tables = dropTable[1]!.matchAll(new RegExp(IDENT, "gu"));
    for (const [raw] of tables) {
      const key = newlyCreatedTable(raw, created);
      if (key) created.delete(key);
      else found.push({ kind: "drop table", table: tableParts(raw).at(-1)! });
    }
    return found;
  }
  const alter = new RegExp(
    String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${IDENT}) (.*)$`,
    "iu",
  ).exec(code);
  if (!alter) return found;
  const raw = alter[1]!;
  const table = tableParts(raw).at(-1)!;
  const actions = alter[2]!;
  const key = newlyCreatedTable(raw, created);
  if (key) {
    if (/^(?:RENAME TO|SET SCHEMA)\b/iu.test(actions)) created.delete(key);
    return found;
  }
  if (/(?:^|, *)DROP (?:COLUMN\b|(?!CONSTRAINT\b))/iu.test(actions))
    found.push({ kind: "drop column", table });
  if (/^RENAME TO\b/iu.test(actions))
    found.push({ kind: "rename table", table });
  else if (/^RENAME (?!CONSTRAINT\b)/iu.test(actions))
    found.push({ kind: "rename column", table });
  if (/^SET SCHEMA\b/iu.test(actions))
    found.push({ kind: "move schema", table });
  return found;
}

const firstCodeLine = (text: string) =>
  (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("--")) ?? text
  ).slice(0, 160);

/** Unmarked contractions in one migration's SQL. */
export function findUnmarkedContractions(
  migration: string,
  sql: string,
): Contraction[] {
  const created = new Set<string>();
  return statements(sql).flatMap((statement) => {
    const create = CREATE_TABLE.exec(statement.code.trim());
    if (create) {
      created.add(tableKey(create[2]!, /^temp/iu.test(create[1] ?? "")));
      return [];
    }
    const contractions = contractionsIn(statement, created);
    if (MARKER.test(statement.comments)) return [];
    return contractions.map((found) => ({
      migration,
      ...found,
      statement: firstCodeLine(statement.text),
    }));
  });
}

export function checkMigrationContractions(drizzleDir: string): Contraction[] {
  return readdirSync(drizzleDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((migration) =>
      findUnmarkedContractions(
        migration,
        readFileSync(join(drizzleDir, migration, "migration.sql"), "utf8"),
      ),
    );
}

export function formatContractions(found: Contraction[]): string {
  return [
    "Migrations contract the schema the deployed Worker may still read:",
    ...found.map(
      (item) =>
        `  ${item.migration}: ${item.kind} "${item.table}"\n    ${item.statement}`,
    ),
    "Add `-- cubby:contract <reason>` above each statement once no deployed reader",
    "needs the shape (docs/runbooks/production-migrations.md#contraction-markers).",
  ].join("\n");
}

if (import.meta.main) {
  const found = checkMigrationContractions(
    join(import.meta.dirname, "../../drizzle"),
  );
  if (found.length) {
    console.error(formatContractions(found));
    process.exit(1);
  }
}
