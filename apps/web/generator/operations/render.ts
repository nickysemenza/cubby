import { globSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

import { tsModule, tsReference } from "../artifacts.ts";
import type { EntityArtifacts } from "../entities/declarations.ts";
import {
  collectOperationIds,
  collectOperationHandlers,
  collectOperations,
  loadContracts,
} from "./collect.ts";

const renderOperationRegistry = async (): Promise<string> => {
  const operations = [...(await collectOperations())].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return tsModule({
    imports: [
      {
        from: "~/lib/operation-registry-types",
        typeOnly: true,
        names: [
          "OperationRegistry",
          "RegistryKeys",
          "RegisteredKind",
          "RegistryIdOfKind",
        ],
      },
    ],
    consts: [
      {
        name: "OPERATIONS",
        value: Object.fromEntries(
          operations.map(
            ([
              operation,
              { kind, exposure, observability, command, exportName },
            ]) => [
              operation,
              {
                kind,
                ...(exposure === undefined ? {} : { exposure }),
                ...(observability.entities.length
                  ? { entities: observability.entities }
                  : {}),
                ...(observability.productPhases.length
                  ? { productPhases: observability.productPhases }
                  : {}),
                ...(command === undefined
                  ? {}
                  : {
                      command,
                      clientDomain: exportName.replace(/Contract$/u, ""),
                    }),
              },
            ],
          ),
        ),
        satisfies: "OperationRegistry",
      },
    ],
    types: [
      {
        name: "OperationId",
        target: "RegistryKeys<typeof OPERATIONS>",
      },
      {
        name: "RegisteredOperationKind<Id extends OperationId>",
        target: "RegisteredKind<typeof OPERATIONS, Id>",
      },
      {
        name: 'OperationIdOfKind<Kind extends "query" | "mutation" | "subscription">',
        target: "RegistryIdOfKind<typeof OPERATIONS, Kind>",
      },
    ],
  });
};

const renderOperationHandlers = async (): Promise<string> => {
  const { operations, subscriptions } = await collectOperationHandlers();
  const handlerKey = (file: string) => {
    const path = posix.relative("server/operation-runtime", file);
    return path.startsWith("../") ? path : "./" + path;
  };
  const table = (handlers: typeof operations) =>
    Object.fromEntries(
      [...handlers]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, handler]) => [
          id,
          [
            // Keys match `import.meta.glob` in operation-handlers.server.ts,
            // which resolves relative to server/operation-runtime/.
            handlerKey(handler.file),
            handler.exportName,
          ],
        ]),
    );
  return tsModule({
    imports: [
      {
        from: "~/server/operation-runtime/operation-handlers.server",
        typeOnly: true,
        names: ["UnaryHandlerTable", "StreamHandlerTable"],
      },
    ],
    consts: [
      {
        name: "OPERATION_HANDLERS",
        value: table(operations),
        satisfies: "UnaryHandlerTable",
      },
      {
        name: "WORKFLOW_STREAM_HANDLERS",
        value: table(subscriptions),
        satisfies: "StreamHandlerTable",
      },
    ],
  });
};

const OVERRIDES_ROOT = fileURLToPath(
  new URL(
    "../../src/integrations/tanstack-query/operation-overrides/",
    import.meta.url,
  ),
);

const OVERRIDE_EXCLUDE = [
  "**/*.{test,spec}.*",
  "**/.lint-fixture-*",
  "**/.lint-fixture-*/**",
];

/** One browser domain module per contract, so a route bundles only its own. */
const renderOperationDomains = async (): Promise<EntityArtifacts[]> => {
  const overrideFiles = globSync("**/*.{ts,tsx,js,jsx}", {
    cwd: OVERRIDES_ROOT,
    exclude: OVERRIDE_EXCLUDE,
  })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  const overrides = new Map<string, string>();
  for (const file of overrideFiles) {
    const key = file.replace(/\.(?:ts|tsx|js|jsx)$/u, "");
    if (overrides.has(key))
      throw new Error(
        `Duplicate operation-overrides module for ${key}: ${overrides.get(key)} and ${file}.`,
      );
    overrides.set(key, file);
  }
  const contracts = (await loadContracts()).filter(
    ({ exportName, contract }) => {
      if (contract.browserDomain !== false) return true;
      const commandOp = Object.entries(contract.ops).find(
        ([, def]) => def.command !== undefined,
      );
      if (commandOp)
        throw new Error(
          `${exportName}.${commandOp[0]} declares command metadata but sets browserDomain: false.`,
        );
      return false;
    },
  );
  const names = new Set(
    contracts.map(({ exportName }) => exportName.replace(/Contract$/u, "")),
  );
  for (const [override, file] of overrides)
    if (!names.has(override))
      throw new Error(
        `operation-overrides/${file} does not match a browser contract.`,
      );
  return contracts.map(({ exportName, module }) => {
    const name = exportName.replace(/Contract$/u, "");
    const overridden = overrides.has(name);
    return {
      relativePath: `apps/web/src/integrations/tanstack-query/generated/domains/${name}.gen.ts`,
      source: tsModule({
        imports: [
          { from: module, names: [exportName] },
          {
            from: "~/integrations/tanstack-query/operation-catalog",
            names: ["defineOperationDomain"],
          },
          ...(overridden
            ? [
                {
                  from: `~/integrations/tanstack-query/operation-overrides/${name}`,
                  names: [`${name}Overrides`],
                },
              ]
            : []),
        ],
        bindings: [
          {
            name,
            factory: "defineOperationDomain",
            args: [
              tsReference(exportName),
              ...(overridden ? [tsReference(`${name}Overrides`)] : []),
            ],
          },
        ],
      }),
    };
  });
};

export const renderOperationArtifacts = async (): Promise<{
  artifacts: EntityArtifacts[];
  operationIds: string[];
}> => ({
  artifacts: [
    {
      relativePath: "apps/web/src/server/generated/operation-contracts.gen.ts",
      source: tsModule({
        exports: (await loadContracts()).map(({ module, exportName }) => ({
          from: module,
          names: [exportName],
        })),
      }),
    },
    {
      relativePath: "apps/web/src/lib/generated/operation-registry.gen.ts",
      source: await renderOperationRegistry(),
    },
    {
      relativePath:
        "apps/web/src/server/generated/operation-handler-data.gen.ts",
      source: await renderOperationHandlers(),
    },
    ...(await renderOperationDomains()),
  ],
  operationIds: await collectOperationIds(),
});
