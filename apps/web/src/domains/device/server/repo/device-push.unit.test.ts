import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, userId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import {
  deliveryLiveActivityRegistration,
  device,
  deviceInstall,
} from "~/server/db/schema";

import {
  registerDeliveryLiveActivity,
  registerDevicePush,
} from "./device-push";

const MEMBER_ID = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000101",
);
const DEVICE_ID = parseEntityId(
  "device",
  "00000000-0000-4000-8000-000000000201",
);
const INSTALL_ID = parseEntityId(
  "deviceInstall",
  "00000000-0000-4000-8000-000000000301",
);
const SESSION_ID = "00000000-0000-4000-8000-000000000401";
const ACTOR_USER_ID = userId.parse("user-synthetic-01");

const BASE_ACTOR: ActorContext = fromPartial<ActorContext>({
  userId: ACTOR_USER_ID,
  deviceId: DEVICE_ID,
  deviceInstallId: INSTALL_ID,
  agentId: null,
  runId: null,
});

type FakeDbOptions = {
  memberRow?: { id: string; shortcode: string; name: string } | null;
  installRow?: {
    id: string;
    deviceId: string;
    pushRegistration: unknown;
  } | null;
  deviceRow?: { id: string } | null;
  liveActivityRow?: { id: string } | null;
};

function createFakeDevicePushDb(options: FakeDbOptions = {}) {
  const ops: string[] = [];
  const memberRow =
    options.memberRow === undefined
      ? { id: MEMBER_ID, shortcode: "LPY-AAA2", name: "Synthetic Member" }
      : options.memberRow;
  const installRow =
    options.installRow === undefined
      ? { id: INSTALL_ID, deviceId: DEVICE_ID, pushRegistration: null }
      : options.installRow;
  const deviceRow =
    options.deviceRow === undefined ? { id: DEVICE_ID } : options.deviceRow;
  const liveActivityRow = options.liveActivityRow ?? null;

  const makeSelectChain = () => ({
    from: (table: unknown) => {
      const tableName =
        table === deviceInstall
          ? "deviceInstall"
          : table === device
            ? "device"
            : table === deliveryLiveActivityRegistration
              ? "deliveryLiveActivityRegistration"
              : "other";
      const rows =
        table === deviceInstall
          ? installRow
            ? [installRow]
            : []
          : table === device
            ? deviceRow
              ? [deviceRow]
              : []
            : table === deliveryLiveActivityRegistration
              ? liveActivityRow
                ? [liveActivityRow]
                : []
              : [];
      return {
        where: () => ({
          for: (mode: string) => {
            ops.push(`select:${tableName}:for:${mode}`);
            return Promise.resolve(rows);
          },
          limit: (count: number) => {
            ops.push(`select:${tableName}:limit:${count}`);
            return Promise.resolve(rows.slice(0, count));
          },
        }),
      };
    },
  });

  const makeMutationClient = () =>
    fromPartial<DatabaseClient & { rollback: () => void }>({
      rollback: () => undefined,
      execute: async () => {
        ops.push("execute");
        return { rows: memberRow ? [memberRow] : [] };
      },
      select: () => makeSelectChain() as never,
      update: () =>
        ({
          set: () => ({
            where: () => {
              ops.push("update");
              return Promise.resolve([]);
            },
          }),
        }) as never,
      insert: () =>
        ({
          values: () => {
            ops.push("insert");
            return Promise.resolve([]);
          },
        }) as never,
      delete: () =>
        ({
          where: () => {
            ops.push("delete");
            return Promise.resolve([]);
          },
        }) as never,
    });

  const root = fromPartial<DatabaseClient>({
    execute: async () => {
      ops.push("execute:member");
      return { rows: memberRow ? [memberRow] : [] };
    },
    transaction: async (callback: (tx: DatabaseClient) => Promise<unknown>) => {
      ops.push("tx:begin");
      return callback(makeMutationClient());
    },
  });

  return {
    db: createDatabase(() => ({
      client: root,
      withConnection: (run) => run(root),
    })),
    ops,
  };
}

describe("device-push install ownership and lock preamble", () => {
  const pushInput = {
    token: "a".repeat(64),
    environment: "development" as const,
    appIdentity: "production" as const,
    enabled: true,
  };
  const liveActivityInput = {
    environment: "development" as const,
    appIdentity: "production" as const,
    pushToStartToken: "b".repeat(64),
  };

  it("rejects missing install, device, or session with endpoint-specific messages", async () => {
    const { db, ops } = createFakeDevicePushDb();
    for (const [actor, sessionId] of [
      [{ ...BASE_ACTOR, deviceInstallId: null }, SESSION_ID],
      [{ ...BASE_ACTOR, deviceId: null }, SESSION_ID],
      [BASE_ACTOR, null],
    ] as const) {
      await expect(
        registerDevicePush(db, actor, sessionId, pushInput),
      ).rejects.toThrow(
        "Notification registration requires this install and an active app login.",
      );
      await expect(
        registerDeliveryLiveActivity(db, actor, sessionId, liveActivityInput),
      ).rejects.toThrow(
        "Delivery Live Activity registration requires this install and an active app login.",
      );
    }
    expect(ops).toEqual([]);
  });

  it("rejects logins without a linked member ledger party before starting a transaction", async () => {
    const pushDb = createFakeDevicePushDb({ memberRow: null });
    await expect(
      registerDevicePush(pushDb.db, BASE_ACTOR, SESSION_ID, pushInput),
    ).rejects.toThrow(
      "Link this login to a household member before enabling notifications.",
    );
    expect(pushDb.ops).toEqual(["execute:member"]);

    const liveDb = createFakeDevicePushDb({ memberRow: null });
    await expect(
      registerDeliveryLiveActivity(
        liveDb.db,
        BASE_ACTOR,
        SESSION_ID,
        liveActivityInput,
      ),
    ).rejects.toThrow(
      "Link this login to a household member before enabling delivery Live Activities.",
    );
    expect(liveDb.ops).toEqual(["execute:member"]);
  });

  it("locks deviceInstall FOR UPDATE and rejects missing install or foreign-owned device", async () => {
    for (const missingCase of [
      { installRow: null },
      { deviceRow: null },
    ] as const) {
      const pushDb = createFakeDevicePushDb(missingCase);
      await expect(
        registerDevicePush(pushDb.db, BASE_ACTOR, SESSION_ID, pushInput),
      ).rejects.toThrow("This install must belong to the signed-in member.");
      expect(pushDb.ops).toContain("select:deviceInstall:for:update");

      const liveDb = createFakeDevicePushDb(missingCase);
      await expect(
        registerDeliveryLiveActivity(
          liveDb.db,
          BASE_ACTOR,
          SESSION_ID,
          liveActivityInput,
        ),
      ).rejects.toThrow("This install must belong to the signed-in member.");
      expect(liveDb.ops).toContain("select:deviceInstall:for:update");
    }
  });

  it("completes registration after verifying member party, FOR UPDATE install lock, and owned parent device", async () => {
    const pushDb = createFakeDevicePushDb();
    await expect(
      registerDevicePush(pushDb.db, BASE_ACTOR, SESSION_ID, pushInput),
    ).resolves.toEqual({ registered: true });
    expect(pushDb.ops.slice(0, 4)).toEqual([
      "execute:member",
      "tx:begin",
      "select:deviceInstall:for:update",
      "select:device:limit:1",
    ]);

    const liveDb = createFakeDevicePushDb();
    await expect(
      registerDeliveryLiveActivity(
        liveDb.db,
        BASE_ACTOR,
        SESSION_ID,
        liveActivityInput,
      ),
    ).resolves.toEqual({ registered: true });
    expect(liveDb.ops.slice(0, 4)).toEqual([
      "execute:member",
      "tx:begin",
      "select:deviceInstall:for:update",
      "select:device:limit:1",
    ]);
  });
});
