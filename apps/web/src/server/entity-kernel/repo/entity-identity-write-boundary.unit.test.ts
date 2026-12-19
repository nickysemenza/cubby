import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const OWNING_ENTITY_IDENTITY_WRITER =
  "src/server/entity-kernel/repo/entity-identity-writer.ts";

const TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "insertAndReturn",
  "updateAndReturn",
  "touchUpdatedAt",
  "removeRows",
]);

const ENTITY_TABLE_TARGET =
  '(?:(?:"?[A-Za-z_][\\w$]*"?\\s*\\.\\s*)?(?:"Entity"|Entity(?![A-Za-z0-9_$])))';

const RAW_SQL_MUTATION_RE = new RegExp(
  `\\b(?:(?:INSERT\\s+INTO|DELETE\\s+FROM(?:\\s+ONLY)?)\\s+${ENTITY_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${ENTITY_TABLE_TARGET}(?:\\s+(?:AS\\s+)?(?:"[A-Za-z_][\\w$]*"|[A-Za-z_][\\w$]*))?\\s+SET\\b)`,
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

function isEntitySqlIdentifierText(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:(?:"?[A-Za-z_][\w$]*"?\s*\.\s*)?"?Entity"?)$/u.test(trimmed);
}

function findDirectEntityIdentityMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  // Every detectable Entity table/SQL write references either the Drizzle
  // table symbol or a SQL DML keyword; skipping unrelated UI files avoids
  // parsing thousands of files with zero loss of coverage.
  if (
    !/\bentityIdentity\b|\b(?:INSERT\s+INTO|UPDATE\b|DELETE\s+FROM)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);
  const tableAliases = new Set<string>(["entityIdentity"]);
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

  const isEntityTableExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "entityIdentity") return true;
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

  const containsEntityTableArg = (raw: unknown): boolean => {
    if (isEntityTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some((prop) => {
        if (!isAstNode(prop) || prop.type !== "Property") return false;
        const key = staticPropertyName(prop.key, Boolean(prop.computed));
        return key === "table" && isEntityTableExpr(prop.value);
      });
    }
    return false;
  };

  const isEntitySqlTokenExpr = (raw: unknown): boolean => {
    if (isEntityTableExpr(raw)) return true;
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
    if (text !== null && isEntitySqlIdentifierText(text)) {
      return true;
    }
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isEntitySqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isEntitySqlTokenExpr(expr.quasi);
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
        return isEntitySqlIdentifierText(part);
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isEntitySqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  // Pass 1: collect import aliases (e.g. `entityIdentity as ent`, `removeRows as delRows`).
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
      if (imported === "entityIdentity") {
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
    if (isEntityTableExpr(rhs)) updated ||= addAlias(tableAliases, name);
    if (isTableMutatingHelperExpr(rhs)) {
      updated ||= addAlias(tableMutatingHelperAliases, name);
    }
    if (isEntitySqlTokenExpr(rhs)) updated ||= addAlias(sqlTokenAliases, name);
    const expr = unwrapExpression(rhs);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      for (const prop of expr.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const propName = staticPropertyName(prop.key, Boolean(prop.computed));
        if (!propName) continue;
        if (isEntityTableExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyTableAliases,
            name,
            propName,
          );
        }
        if (isEntitySqlTokenExpr(prop.value)) {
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
        keyName === "entityIdentity" ||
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
            if (isEntityTableExpr(node.right)) {
              changed ||= addObjectPropAlias(
                objectPropertyTableAliases,
                obj.name,
                propName,
              );
            }
            if (isEntitySqlTokenExpr(node.right)) {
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
          isEntityTableExpr(args[0])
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
        args.some((arg) => containsEntityTableArg(arg))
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
          if (isEntitySqlTokenExpr(expr)) {
            const nextQuasi = quasis[i + 1] as AstNode | undefined;
            const nextVal = nextQuasi?.value as
              | { cooked?: string; raw?: string }
              | undefined;
            const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
            const alreadyQuoted =
              rendered.endsWith('"') && nextPart.startsWith('"');
            rendered += alreadyQuoted ? "Entity" : '"Entity"';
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

describe('Entity ("Entity" / entityIdentity) write boundary', () => {
  it('forbids direct "Entity" mutations outside entity-identity-writer.ts across src/ and tooling/', () => {
    const files = globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          // Test-only harness helpers under src/server/testing/* and tooling/test/*
          // and DDL definitions under tooling/db-ddl/* are outside the runtime
          // write boundary.
          !file.startsWith("src/server/testing/") &&
          !file.startsWith("tooling/test/") &&
          !file.startsWith("tooling/db-ddl/"),
      )
      .sort();

    expect(files).toContain(OWNING_ENTITY_IDENTITY_WRITER);
    expect(files).toContain("tooling/factories/base-world.ts");
    expect(files).toContain("tooling/scenarios/performance.ts");

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      if (relPath === OWNING_ENTITY_IDENTITY_WRITER) continue;
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      violations.push(
        ...findDirectEntityIdentityMutationViolations(relPath, source),
      );
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  });

  it("catches direct, aliased, table-helper, interpolated-SQL, sql.identifier, getTableName, and schema-qualified bypasses", () => {
    const bypassSamples = [
      // Direct Drizzle table mutations
      `await tx.insert(entityIdentity).values({ id, kind: "product", shortcode });`,
      `await tx\n  .update(entityIdentity)\n  .set({ deletedAt: now })\n  .where(eq(entityIdentity.id, id));`,
      `await tx.delete(entityIdentity).where(eq(entityIdentity.id, id));`,
      // Aliased imports & local / destructured / chained table aliases
      `import { entityIdentity as ent } from "~/server/db/entity-identity-schema";\nawait tx.update(ent).set({ deletedAt: null });`,
      `const ent = entityIdentity;\nawait tx.insert(ent).values({ id, kind: "product", shortcode });`,
      `const { entityIdentity: ent } = schema;\nawait tx.delete(ent).where(eq(ent.id, id));`,
      `const first = schema.entityIdentity;\nconst second = first;\nawait tx.update(second).set({ mergedIntoId: keepId });`,
      // Generic table-mutating helpers
      `await updateAndReturn(tx, entityIdentity, { deletedAt: null }, where);`,
      `await removeRows(tx, { table: entityIdentity, where, mode: "soft" }, now);`,
      `import { insertAndReturn as insRow } from "~/server/db/helpers/crud";\nawait insRow(tx, entityIdentity, row);`,
      // Interpolated Drizzle SQL templates (direct, aliased, sql.identifier, sql.raw, getTableName)
      `await tx.execute(sql\`INSERT INTO \${entityIdentity} (id, kind, shortcode) VALUES (\${id}, 'product', \${code})\`);`,
      `const ent = entityIdentity;\nawait tx.execute(sql\`UPDATE \${ent} SET "deletedAt" = NULL WHERE id = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM \${schema.entityIdentity} WHERE id = \${id}\`);`,
      `const ident = sql.identifier("Entity");\nawait tx.execute(sql\`DELETE FROM \${ident} WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE \${sql.identifier(getTableName(entityIdentity))} SET "deletedAt" = now() WHERE id = \${id}\`);`,
      `import { getTableName as tblName, sql as rawSql } from "drizzle-orm";\nconst name = tblName(entityIdentity);\nconst ident = rawSql.identifier(name);\nawait tx.execute(rawSql\`DELETE FROM \${ident} WHERE id = \${id}\`);`,
      `const rawTable = sql.raw('public."Entity"');\nawait tx.execute(sql\`INSERT INTO \${rawTable} (id, kind, shortcode) VALUES (\${id}, 'product', \${code})\`);`,
      `const tbl = sql\`"Entity"\`;\nawait tx.execute(sql\`UPDATE \${tbl} e SET "mergedIntoId" = \${keepId} WHERE e.id = \${id}\`);`,
      // Raw & schema-qualified SQL DML
      `await tx.execute(sql\`UPDATE "Entity" SET "deletedAt" = now() WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE "Entity" e SET "mergedIntoId" = \${keepId} WHERE e.id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE ONLY public."Entity" AS e SET "deletedAt" = NULL WHERE e.id = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "Entity" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`INSERT INTO "Entity" (id, kind, shortcode) VALUES (\${id}, 'product', \${code})\`);`,
      `await tx.execute(sql\`INSERT INTO public."Entity" (id, kind, shortcode) VALUES (\${id}, 'product', \${code})\`);`,
      `await tx.execute(sql\`UPDATE public.Entity SET "deletedAt" = now() WHERE id = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "public"."Entity" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE "public"."Entity" AS "e" SET "deletedAt" = now()\`);`,
      `await client.query(\`UPDATE "\${getTableName(entityIdentity)}" SET "deletedAt" = now()\`);`,
      `const obj = { table: entityIdentity };\nawait tx.delete(obj.table);`,
      `const obj = { table: entityIdentity };\nconst alias = obj;\nawait tx.update(alias.table).set({ deletedAt: now });`,
      `const obj = { table: entityIdentity };\nconst { table: ent } = obj;\nawait tx.delete(ent);`,
      `await client.query('UPDATE public."Entity" SET "deletedAt" = NULL WHERE id = $1', [id]);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectEntityIdentityMutationViolations(
          "synthetic/bypass.ts",
          sample,
        ),
      ).toHaveLength(1);
    }

    const readOnlySamples = [
      `await tx.select().from(entityIdentity).where(eq(entityIdentity.id, id));`,
      `await tx.execute(sql\`SELECT id, kind FROM "Entity" WHERE "deletedAt" IS NULL\`);`,
      `await tx.execute(sql\`SELECT p.id FROM "Product" p JOIN "Entity" e ON e.id = p.id\`);`,
      `await tx.execute(sql\`SELECT * FROM public."Entity" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "EntityKindCountDelta" RETURNING kind, delta\`);`,
      `await tx.execute(sql\`INSERT INTO "EntityKindCount" (kind, "liveCount") VALUES ('product', 1)\`);`,
      `await tx.execute(sql\`UPDATE "EntityLink" SET quantity = 2 WHERE id = \${id}\`);`,
      `const msg = "Failed to update entity metadata";`,
      `// Never call tx.update(entityIdentity) outside entity-identity-writer.ts.`,
    ];
    for (const sample of readOnlySamples) {
      expect(
        findDirectEntityIdentityMutationViolations(
          "synthetic/readonly.ts",
          sample,
        ),
      ).toEqual([]);
    }
  });
});
