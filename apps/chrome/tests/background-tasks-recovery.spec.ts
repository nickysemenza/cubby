import { expect, test } from "@playwright/test";
import { recoverInterruptedWork } from "../src/background-tasks.ts";

function installChromeMocks(opts: {
  runner: {
    tabId: number;
    taskId: string;
    grantId?: string;
    startedAt: number;
  };
  tabActive: boolean;
}) {
  const removedTabs: number[] = [];
  const sessionStore: Record<string, unknown> = { runner: opts.runner };
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const previousNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );

  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: {
          get: async () => ({
            connection: {
              origin: "http://localhost:3000",
              installationId: "00000000-0000-4000-8000-000000000001",
              deviceLabel: "Test Chrome",
              refusedAt: null,
              refusal: null,
            },
            config: {
              config: {
                version: 2,
                grant: { id: "synthetic-grant" },
                knownIndex: { hashes: [] },
              },
            },
          }),
        },
        session: {
          get: async (keys: string | string[] | null) => {
            if (keys === null) return { ...sessionStore };
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(
              list
                .filter((k) => k in sessionStore)
                .map((k) => [k, sessionStore[k]]),
            );
          },
          set: async (values: Record<string, unknown>) => {
            Object.assign(sessionStore, values);
          },
          remove: async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
              delete sessionStore[key];
            }
          },
        },
      },
      tabs: {
        get: async (tabId: number) => ({
          id: tabId,
          active: opts.tabActive,
        }),
        remove: async (tabId: number) => {
          removedTabs.push(tabId);
        },
      },
    },
  });

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async (
          _name: string,
          optionsOrCallback:
            | ((lock: object) => Promise<unknown>)
            | Record<string, unknown>,
          maybeCallback?: (lock: object) => Promise<unknown>,
        ) => {
          const callback =
            typeof optionsOrCallback === "function"
              ? optionsOrCallback
              : maybeCallback;
          return callback ? await callback({}) : undefined;
        },
      },
    },
  });

  return {
    removedTabs,
    sessionStore,
    restore() {
      if (previousChrome) {
        Object.defineProperty(globalThis, "chrome", previousChrome);
      } else {
        Reflect.deleteProperty(globalThis, "chrome");
      }
      if (previousNavigator) {
        Object.defineProperty(globalThis, "navigator", previousNavigator);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    },
  };
}

for (const taskId of ["direct-capture", "evidence:RUN-SYN01"]) {
  test(`recoverInterruptedWork leaves an active ${taskId} tab open`, async () => {
    const env = installChromeMocks({
      runner: {
        tabId: 42,
        taskId,
        grantId: "synthetic-grant",
        startedAt: Date.now(),
      },
      tabActive: true,
    });
    try {
      await recoverInterruptedWork();
      expect(env.removedTabs).toEqual([]);
      expect(env.sessionStore.runner).toBeUndefined();
    } finally {
      env.restore();
    }
  });

  test(`recoverInterruptedWork closes an inactive ${taskId} tab`, async () => {
    const env = installChromeMocks({
      runner: {
        tabId: 43,
        taskId,
        grantId: "synthetic-grant",
        startedAt: Date.now(),
      },
      tabActive: false,
    });
    try {
      await recoverInterruptedWork();
      expect(env.removedTabs).toEqual([43]);
      expect(env.sessionStore.runner).toBeUndefined();
    } finally {
      env.restore();
    }
  });
}
