import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

const OWNING_TRANSACTION_IMPORT_RECORD_WRITER =
  "src/domains/transaction-import/server/repo/transaction-import-record-writer.ts";

const TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "insertAndReturn",
  "updateAndReturn",
  "touchUpdatedAt",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
  "removeRows",
]);

const TRANSACTION_IMPORT_RECORD_TABLE_TARGET =
  '(?:(?:"?[A-Za-z_][\\w$]*"?\\s*\\.\\s*)?(?:"TransactionImportRecord"|TransactionImportRecord(?![A-Za-z0-9_$])))';

const RAW_SQL_MUTATION_RE = new RegExp(
  `\\b(?:(?:INSERT\\s+INTO|DELETE\\s+FROM(?:\\s+ONLY)?|MERGE\\s+INTO|TRUNCATE(?:\\s+TABLE)?(?:\\s+ONLY)?)\\s+${TRANSACTION_IMPORT_RECORD_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${TRANSACTION_IMPORT_RECORD_TABLE_TARGET}(?:\\s+(?:AS\\s+)?(?:"[A-Za-z_][\\w$]*"|[A-Za-z_][\\w$]*))?\\s+SET\\b)`,
  "iu",
);

const DRIZZLE_MUTATION_METHODS = new Set(["insert", "update", "delete"]);

type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "table_helper_mutation" | "raw_sql_mutation";
  excerpt: string;
};

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function walkAst(root: unknown, visit: (node: AstNode) => void): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i]);
      continue;
    }
    if (isAstNode(current)) {
      visit(current);
      const keys = Object.keys(current);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "type" || key === "start" || key === "end") continue;
        const child = current[key];
        if (child && typeof child === "object") stack.push(child);
      }
    }
  }
}

function unwrapExpression(node: unknown): AstNode | null {
  let current = isAstNode(node) ? node : null;
  while (current) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression"
    ) {
      current = isAstNode(current.expression) ? current.expression : null;
      continue;
    }
    break;
  }
  return current;
}

function staticPropertyName(node: unknown, computed: boolean): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (
    !computed &&
    expr.type === "Identifier" &&
    typeof expr.name === "string"
  ) {
    return expr.name;
  }
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  return null;
}

function staticStringValue(node: unknown): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  if (
    expr.type === "TemplateLiteral" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length === 0 &&
    Array.isArray(expr.quasis) &&
    expr.quasis.length === 1
  ) {
    const quasi = expr.quasis[0] as AstNode | undefined;
    const value = quasi?.value as { cooked?: string; raw?: string } | undefined;
    return value?.cooked ?? value?.raw ?? null;
  }
  return null;
}

function isTransactionImportRecordSqlIdentifierText(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:(?:"?[A-Za-z_][\w$]*"?\s*\.\s*)?"?TransactionImportRecord"?)$/u.test(
    trimmed,
  );
}

function findDirectTransactionImportRecordMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  // Every detectable TransactionImportRecord table/SQL write references either
  // the Drizzle table symbol or a SQL DML keyword; skipping unrelated UI files
  // avoids parsing thousands of files with zero loss of coverage.
  if (
    !/\btransactionImportRecord\b|\b(?:INSERT\s+INTO|UPDATE\b|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\b)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);
  const tableAliases = new Set<string>(["transactionImportRecord"]);
  const tableMutatingHelperAliases = new Set<string>(
    TABLE_MUTATING_HELPER_NAMES,
  );
  const sqlTokenAliases = new Set<string>();
  const objectPropertyTableAliases = new Map<string, Set<string>>();
  const objectPropertySqlTokenAliases = new Map<string, Set<string>>();

  const addObjectPropAlias = (
    map: Map<string, Set<string>>,
    objName: string,
    propName: string,
  ): boolean => {
    let props = map.get(objName);
    if (!props) {
      props = new Set<string>();
      map.set(objName, props);
    }
    if (props.has(propName)) return false;
    props.add(propName);
    return true;
  };

  const isTransactionImportRecordTableExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "transactionImportRecord") return true;
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyTableAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    return false;
  };

  const isTableMutatingHelperExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableMutatingHelperAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      return prop !== null && TABLE_MUTATING_HELPER_NAMES.has(prop);
    }
    return false;
  };

  const containsTransactionImportRecordTableArg = (raw: unknown): boolean => {
    if (isTransactionImportRecordTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some((prop) => {
        if (!isAstNode(prop) || prop.type !== "Property") return false;
        const key = staticPropertyName(prop.key, Boolean(prop.computed));
        return (
          key === "table" && isTransactionImportRecordTableExpr(prop.value)
        );
      });
    }
    return false;
  };

  const isTransactionImportRecordSqlTokenExpr = (raw: unknown): boolean => {
    if (isTransactionImportRecordTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return sqlTokenAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertySqlTokenAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    const text = staticStringValue(expr);
    if (text !== null && isTransactionImportRecordSqlIdentifierText(text)) {
      return true;
    }
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isTransactionImportRecordSqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isTransactionImportRecordSqlTokenExpr(expr.quasi);
    }
    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      const hasRawName = quasis.some((quasi) => {
        const val = (quasi as AstNode | undefined)?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        const part = val?.cooked ?? val?.raw ?? "";
        return isTransactionImportRecordSqlIdentifierText(part);
      });
      return (
        hasRawName ||
        expressions.some((subExpr) =>
          isTransactionImportRecordSqlTokenExpr(subExpr),
        )
      );
    }
    return false;
  };

  // Pass 1: collect import aliases (e.g. `transactionImportRecord as tir`, `removeRows as delRows`).
  walkAst(program, (node) => {
    if (node.type !== "ImportDeclaration") return;
    const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
    for (const spec of specifiers) {
      if (!isAstNode(spec) || spec.type !== "ImportSpecifier") continue;
      const imported = isAstNode(spec.imported)
        ? typeof spec.imported.name === "string"
          ? spec.imported.name
          : typeof spec.imported.value === "string"
            ? spec.imported.value
            : null
        : null;
      const local =
        isAstNode(spec.local) && typeof spec.local.name === "string"
          ? spec.local.name
          : null;
      if (!imported || !local) continue;
      if (imported === "transactionImportRecord") {
        tableAliases.add(local);
      }
      if (TABLE_MUTATING_HELPER_NAMES.has(imported)) {
        tableMutatingHelperAliases.add(local);
      }
    }
  });

  const addAlias = (set: Set<string>, name: string): boolean => {
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };

  const propagateIdentifierAlias = (name: string, rhs: unknown): boolean => {
    let updated = false;
    if (isTransactionImportRecordTableExpr(rhs)) {
      updated ||= addAlias(tableAliases, name);
    }
    if (isTableMutatingHelperExpr(rhs)) {
      updated ||= addAlias(tableMutatingHelperAliases, name);
    }
    if (isTransactionImportRecordSqlTokenExpr(rhs)) {
      updated ||= addAlias(sqlTokenAliases, name);
    }
    const expr = unwrapExpression(rhs);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      for (const prop of expr.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const propName = staticPropertyName(prop.key, Boolean(prop.computed));
        if (!propName) continue;
        if (isTransactionImportRecordTableExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyTableAliases,
            name,
            propName,
          );
        }
        if (isTransactionImportRecordSqlTokenExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertySqlTokenAliases,
            name,
            propName,
          );
        }
      }
    } else if (expr?.type === "Identifier" && typeof expr.name === "string") {
      for (const propName of objectPropertyTableAliases.get(expr.name) ?? []) {
        updated ||= addObjectPropAlias(
          objectPropertyTableAliases,
          name,
          propName,
        );
      }
      for (const propName of objectPropertySqlTokenAliases.get(expr.name) ??
        []) {
        updated ||= addObjectPropAlias(
          objectPropertySqlTokenAliases,
          name,
          propName,
        );
      }
    }
    return updated;
  };

  const patternLocalName = (target: AstNode | null): string | null => {
    if (target?.type === "Identifier" && typeof target.name === "string") {
      return target.name;
    }
    if (
      target?.type === "AssignmentPattern" &&
      isAstNode(target.left) &&
      target.left.type === "Identifier" &&
      typeof target.left.name === "string"
    ) {
      return target.left.name;
    }
    return null;
  };

  const propagateObjectPatternAliases = (
    pattern: AstNode,
    init: unknown,
  ): boolean => {
    if (!Array.isArray(pattern.properties)) return false;
    const initExpr = unwrapExpression(init);
    const initObjName =
      initExpr?.type === "Identifier" && typeof initExpr.name === "string"
        ? initExpr.name
        : null;
    let updated = false;
    for (const prop of pattern.properties) {
      if (!isAstNode(prop) || prop.type !== "Property") continue;
      const keyName = staticPropertyName(prop.key, Boolean(prop.computed));
      const localName = patternLocalName(
        isAstNode(prop.value) ? prop.value : null,
      );
      if (!keyName || !localName) continue;
      if (
        keyName === "transactionImportRecord" ||
        (initObjName !== null &&
          objectPropertyTableAliases.get(initObjName)?.has(keyName))
      ) {
        updated ||= addAlias(tableAliases, localName);
      } else if (TABLE_MUTATING_HELPER_NAMES.has(keyName)) {
        updated ||= addAlias(tableMutatingHelperAliases, localName);
      }
      if (
        initObjName !== null &&
        objectPropertySqlTokenAliases.get(initObjName)?.has(keyName)
      ) {
        updated ||= addAlias(sqlTokenAliases, localName);
      }
    }
    return updated;
  };

  // Pass 2: propagate local variable / destructuring / assignment aliases to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    walkAst(program, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        if (!id || !node.init) return;
        if (id.type === "Identifier" && typeof id.name === "string") {
          changed ||= propagateIdentifierAlias(id.name, node.init);
        } else if (id.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(id, node.init);
        }
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (left?.type === "Identifier" && typeof left.name === "string") {
          changed ||= propagateIdentifierAlias(left.name, node.right);
        } else if (left?.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(left, node.right);
        } else if (left?.type === "MemberExpression") {
          const obj = unwrapExpression(left.object);
          const propName = staticPropertyName(
            left.property,
            Boolean(left.computed),
          );
          if (
            obj?.type === "Identifier" &&
            typeof obj.name === "string" &&
            propName !== null
          ) {
            if (isTransactionImportRecordTableExpr(node.right)) {
              changed ||= addObjectPropAlias(
                objectPropertyTableAliases,
                obj.name,
                propName,
              );
            }
            if (isTransactionImportRecordSqlTokenExpr(node.right)) {
              changed ||= addObjectPropAlias(
                objectPropertySqlTokenAliases,
                obj.name,
                propName,
              );
            }
          }
        }
      }
    });
  }

  // Pass 3: detect direct Drizzle mutations, table-mutating helpers, and raw/interpolated SQL DML.
  const violations: BoundaryViolation[] = [];
  const excerptFor = (node: AstNode) =>
    typeof node.start === "number" && typeof node.end === "number"
      ? source
          .slice(node.start, Math.min(node.end, node.start + 140))
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "";

  walkAst(program, (node) => {
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      if (callee?.type === "MemberExpression") {
        const method = staticPropertyName(
          callee.property,
          Boolean(callee.computed),
        );
        if (
          method !== null &&
          DRIZZLE_MUTATION_METHODS.has(method) &&
          args.length >= 1 &&
          isTransactionImportRecordTableExpr(args[0])
        ) {
          violations.push({
            file: relPath,
            line: lineNumberAt(source, node.start ?? 0),
            kind: "drizzle_mutation",
            excerpt: `.${method}(${excerptFor(args[0] as AstNode)})`,
          });
        }
      }
      if (
        callee &&
        isTableMutatingHelperExpr(callee) &&
        args.some((arg) => containsTransactionImportRecordTableArg(arg))
      ) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "table_helper_mutation",
          excerpt: excerptFor(node),
        });
      }
      return;
    }

    if (node.type === "TemplateLiteral") {
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      const expressions = Array.isArray(node.expressions)
        ? exprList(node.expressions)
        : [];
      let rendered = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        rendered += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          const expr = expressions[i];
          if (isTransactionImportRecordSqlTokenExpr(expr)) {
            const nextQuasi = quasis[i + 1] as AstNode | undefined;
            const nextVal = nextQuasi?.value as
              | { cooked?: string; raw?: string }
              | undefined;
            const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
            const alreadyQuoted =
              rendered.endsWith('"') && nextPart.startsWith('"');
            rendered += alreadyQuoted
              ? "TransactionImportRecord"
              : '"TransactionImportRecord"';
          } else {
            rendered += "__EXPR__";
          }
        }
      }
      const match = RAW_SQL_MUTATION_RE.exec(rendered);
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
      }
      return;
    }

    if (node.type === "Literal" && typeof node.value === "string") {
      const match = RAW_SQL_MUTATION_RE.exec(node.value);
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
      }
    }
  });

  return violations;
}

function exprList(expressions: unknown[]): unknown[] {
  return expressions;
}

describe('TransactionImportRecord ("TransactionImportRecord" / transactionImportRecord) write boundary', () => {
  it('forbids direct "TransactionImportRecord" mutations outside transaction-import-record-writer.ts across src/ and tooling/', () => {
    const files = globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          !file.startsWith("src/server/testing/") &&
          !file.startsWith("tooling/test/") &&
          !file.startsWith("tooling/db-ddl/"),
      )
      .sort();

    expect(files).toContain(OWNING_TRANSACTION_IMPORT_RECORD_WRITER);
    expect(files).toContain(
      "src/domains/transaction-import/server/repo/source-intake-stages.ts",
    );

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      if (relPath === OWNING_TRANSACTION_IMPORT_RECORD_WRITER) continue;
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      violations.push(
        ...findDirectTransactionImportRecordMutationViolations(relPath, source),
      );
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  });

  it("catches direct, aliased, table-helper, interpolated-SQL, sql.identifier, getTableName, object-alias, and schema-qualified bypasses", () => {
    const bypassSamples = [
      // Direct Drizzle table mutations
      `await tx.insert(transactionImportRecord).values({ importId, statementRowId });`,
      `await tx\n  .update(transactionImportRecord)\n  .set({ rowPosition: 2 })\n  .where(eq(transactionImportRecord.importId, importId));`,
      `await tx.delete(transactionImportRecord).where(eq(transactionImportRecord.statementRowId, rowId));`,
      // Aliased imports & local / destructured / chained table aliases
      `import { transactionImportRecord as tir } from "~/server/db/schema";\nawait tx.insert(tir).values({ importId, statementRowId });`,
      `const tir = transactionImportRecord;\nawait tx.update(tir).set({ rowPosition: 1 });`,
      `const { transactionImportRecord: tir } = schema;\nawait tx.delete(tir).where(eq(tir.importId, importId));`,
      `const first = schema.transactionImportRecord;\nconst second = first;\nawait tx.update(second).set({ rowPosition: 3 });`,
      // Object aliases & destructured object properties
      `const obj = { table: transactionImportRecord };\nawait tx.delete(obj.table);`,
      `const obj = { table: transactionImportRecord };\nconst alias = obj;\nawait tx.update(alias.table).set({ rowPosition: 4 });`,
      `const obj = { table: transactionImportRecord };\nconst { table: tir } = obj;\nawait tx.insert(tir).values({ importId, statementRowId });`,
      // Generic table-mutating helpers
      `await updateAndReturn(tx, transactionImportRecord, { rowPosition: 1 }, where);`,
      `await removeRows(tx, { table: transactionImportRecord, where, mode: "hard" }, now);`,
      `import { insertAndReturn as insRow } from "~/server/db/helpers/crud";\nawait insRow(tx, transactionImportRecord, row);`,
      // Interpolated Drizzle SQL templates (direct, aliased, sql.identifier, sql.raw, getTableName)
      `await tx.execute(sql\`INSERT INTO \${transactionImportRecord} ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `const tir = transactionImportRecord;\nawait tx.execute(sql\`UPDATE \${tir} SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM \${schema.transactionImportRecord} WHERE "importId" = \${importId}\`);`,
      `const ident = sql.identifier("TransactionImportRecord");\nawait tx.execute(sql\`DELETE FROM \${ident} WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`UPDATE \${sql.identifier(getTableName(transactionImportRecord))} SET "rowPosition" = 2 WHERE "statementRowId" = \${rowId}\`);`,
      `import { getTableName as tblName, sql as rawSql } from "drizzle-orm";\nconst name = tblName(transactionImportRecord);\nconst ident = rawSql.identifier(name);\nawait tx.execute(rawSql\`DELETE FROM \${ident} WHERE "importId" = \${importId}\`);`,
      `const rawTable = sql.raw('public."TransactionImportRecord"');\nawait tx.execute(sql\`INSERT INTO \${rawTable} ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `const tbl = sql\`"TransactionImportRecord"\`;\nawait tx.execute(sql\`UPDATE \${tbl} m SET "rowPosition" = 5 WHERE m."statementRowId" = \${rowId}\`);`,
      `const holders = { tbl: sql.identifier("TransactionImportRecord") };\nawait tx.execute(sql\`DELETE FROM \${holders.tbl} WHERE "importId" = \${importId}\`);`,
      // Raw, quoted-alias, & schema-qualified SQL DML
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" m SET "rowPosition" = 1 WHERE m."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" "m" SET "rowPosition" = 1 WHERE "m"."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE ONLY public."TransactionImportRecord" AS "m" SET "rowPosition" = 2 WHERE "m"."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM "TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`INSERT INTO "TransactionImportRecord" ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `await tx.execute(sql\`INSERT INTO public."TransactionImportRecord" ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `await tx.execute(sql\`UPDATE public.TransactionImportRecord SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM "public"."TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`MERGE INTO "TransactionImportRecord" USING src ON true WHEN NOT MATCHED THEN INSERT ("importId", "statementRowId") VALUES (src.a, src.b)\`);`,
      `await tx.execute(sql\`TRUNCATE TABLE "TransactionImportRecord"\`);`,
      `await client.query(\`UPDATE "\${getTableName(transactionImportRecord)}" SET "rowPosition" = 1\`);`,
      `await client.query('UPDATE public."TransactionImportRecord" SET "rowPosition" = NULL WHERE "importId" = $1', [importId]);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectTransactionImportRecordMutationViolations(
          "synthetic/bypass.ts",
          sample,
        ),
      ).toHaveLength(1);
    }

    const readOnlySamples = [
      `await tx.select().from(transactionImportRecord).where(eq(transactionImportRecord.importId, importId));`,
      `await tx.execute(sql\`SELECT "importId", "statementRowId" FROM "TransactionImportRecord" WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`SELECT 1 FROM \${transactionImportRecord} member JOIN "TransactionImport" i ON i.id = member."importId"\`);`,
      `await tx.execute(sql\`SELECT * FROM public."TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImport" SET "completedAt" = now() WHERE id = \${importId}\`);`,
      `await tx.execute(sql\`INSERT INTO "SourceTransactionRecord" (id) VALUES (\${rowId})\`);`,
      `const msg = "Failed to update TransactionImportRecord metadata";`,
      `// Never call tx.insert(transactionImportRecord) outside transaction-import-record-writer.ts.`,
    ];
    for (const sample of readOnlySamples) {
      expect(
        findDirectTransactionImportRecordMutationViolations(
          "synthetic/readonly.ts",
          sample,
        ),
      ).toEqual([]);
    }
  });
});
