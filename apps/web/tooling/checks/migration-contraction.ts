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
 * exempt. Migrations up to `CHECKED_AFTER` predate the gate and are immutable.
 *
 *   node apps/web/tooling/checks/migration-contraction.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The last migration merged before this gate; its SQL bytes are immutable. */
export const CHECKED_AFTER =
  "20261208025823_run_operation_mail_purchaser_outcome_idx";

const MARKER = /--\s*cubby:contract\s+\S/u;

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
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      comments += `${sql.slice(i, stop)}\n`;
      code += " ";
      i = stop;
    } else if (rest.startsWith("/*")) {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      comments += `${sql.slice(i, stop)}\n`;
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
    } else if (/^\$[A-Za-z_]*\$/u.test(rest)) {
      const tag = /^\$[A-Za-z_]*\$/u.exec(rest)?.[0] ?? "$$";
      const end = sql.indexOf(tag, i + tag.length);
      // Function and DO bodies are opaque here, like the runner's lock scan.
      code += " $body$ ";
      i = end === -1 ? sql.length : end + tag.length;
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

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?`;

/** `public."Foo"` and `foo` alike, as Postgres resolves them. */
function tableName(raw: string): string {
  const last = raw.split(/\s*\.\s*(?=(?:"|[A-Za-z_]))/u).at(-1) ?? raw;
  return last.startsWith('"') ? last.slice(1, -1) : last.toLowerCase();
}

function createdTables(all: Statement[]): Set<string> {
  const created = new Set<string>();
  const pattern = new RegExp(
    String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})`,
    "giu",
  );
  for (const { code } of all)
    for (const match of code.matchAll(pattern))
      created.add(tableName(match[1]!));
  return created;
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
    for (const raw of dropTable[1]!.split(",")) {
      const table = tableName(raw.trim());
      if (!created.has(table)) found.push({ kind: "drop table", table });
    }
    return found;
  }
  const alter = new RegExp(
    String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${IDENT}) (.*)$`,
    "iu",
  ).exec(code);
  if (!alter) return found;
  const table = tableName(alter[1]!);
  if (created.has(table)) return found;
  const actions = alter[2]!;
  if (/\bDROP COLUMN\b/iu.test(actions))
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
  const all = statements(sql);
  const created = createdTables(all);
  return all.flatMap((statement) =>
    MARKER.test(statement.comments)
      ? []
      : contractionsIn(statement, created).map((found) => ({
          migration,
          ...found,
          statement: firstCodeLine(statement.text),
        })),
  );
}

/** Every unmarked contraction in migrations newer than `checkedAfter`. */
export function checkMigrationContractions(
  drizzleDir: string,
  checkedAfter = CHECKED_AFTER,
): Contraction[] {
  return readdirSync(drizzleDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name > checkedAfter)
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
