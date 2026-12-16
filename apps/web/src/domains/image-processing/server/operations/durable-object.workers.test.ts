import { COMPANION_DEVICE_SYNC_MS } from "@cubby/schemas/values/client-constants";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

import { type DoorbellFrame, doorbellFrame } from "~/lib/doorbell";

import { DRAINED_TTL_MS } from "./durable-object";

type Stub = ReturnType<typeof env.IMAGE_PROCESSING.getByName>;

async function greeting(stub: Stub): Promise<DoorbellFrame> {
  const response = await stub.fetch(
    new Request("https://example.test/socket", {
      headers: { Upgrade: "websocket" },
    }),
  );
  const socket = response.webSocket;
  if (!socket) throw new Error("Missing subscription socket");
  socket.accept();
  const first = await new Promise<string>((resolve) =>
    socket.addEventListener(
      "message",
      (event: MessageEvent) => resolve(String(event.data)),
      { once: true },
    ),
  );
  socket.close();
  return doorbellFrame.parse(JSON.parse(first));
}

const ring = { type: "ring", topic: "imageProcessing.work" };
const ready = { type: "ready", topic: "imageProcessing.work" };
const bothKinds = ["subject_lift", "describe_image"] as const;

describe("image-processing doorbell idle state", () => {
  it("greets ready only while every kind is drained, behind the ring epoch", async () => {
    const stub = env.IMAGE_PROCESSING.getByName(crypto.randomUUID());
    const now = Date.parse("2026-12-06T20:00:00Z"); // noon PT (daytime)
    expect(await greeting(stub)).toEqual(ring);

    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 0 });
    expect(await greeting(stub)).toEqual(ready);

    // A ring between a pull's epoch read and its empty claim keeps the kind open.
    await stub.ring("describe_image");
    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 0 });
    expect(await greeting(stub)).toEqual(ring);

    // A cutout ring reopens only subject_lift.
    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 1 });
    await stub.ring("subject_lift");
    expect(await greeting(stub)).toEqual(ring);
    const pull = {
      installationId: crypto.randomUUID(),
      fingerprint: "synthetic",
      automaticWork: true,
      capableKinds: ["describe_image"] as const,
    };
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: false,
      workEpoch: 2,
      deviceGeneration: 0,
    });

    // A drain expires, so a lost ring delays work at most DRAINED_TTL_MS.
    await stub.markKindsDrained({
      kinds: bothKinds,
      expectedEpoch: 2,
      nowMs: now,
    });
    await stub.recordDeviceSynced({
      ...pull,
      deviceId: crypto.randomUUID(),
      deviceInstallId: crypto.randomUUID(),
      remotePaused: false,
      deviceGeneration: 0,
      nowMs: now,
    });
    expect(
      await stub.checkIdlePull({ ...pull, nowMs: now + DRAINED_TTL_MS - 1 }),
    ).toEqual({ skip: true, remotePaused: false });
    expect(
      await stub.checkIdlePull({ ...pull, nowMs: now + DRAINED_TTL_MS }),
    ).toMatchObject({ skip: false });

    // During quiet hours (2 AM PT), a previously drained kind and synced device
    // stay off Postgres past both TTLs until a ring arrives or morning returns.
    const quietNow = Date.parse("2026-12-07T10:00:00Z");
    expect(await stub.checkIdlePull({ ...pull, nowMs: quietNow })).toEqual({
      skip: true,
      remotePaused: false,
    });
    await stub.ring("describe_image");
    expect(
      await stub.checkIdlePull({ ...pull, nowMs: quietNow }),
    ).toMatchObject({ skip: false });
  });

  it("answers a synced device's idle pull until its hello, age or Device rows change", async () => {
    const stub = env.IMAGE_PROCESSING.getByName(crypto.randomUUID());
    const now = Date.parse("2026-12-06T20:00:00Z"); // noon PT (daytime)
    const deviceId = crypto.randomUUID();
    const deviceInstallId = crypto.randomUUID();
    const pull = {
      installationId: crypto.randomUUID(),
      fingerprint: "synthetic-v1",
      automaticWork: true,
      capableKinds: bothKinds,
      nowMs: now,
    };
    const synced = {
      installationId: pull.installationId,
      deviceId,
      deviceInstallId,
      fingerprint: pull.fingerprint,
      remotePaused: false,
      automaticWork: true,
      deviceGeneration: 0,
      nowMs: now,
    };
    await stub.recordDeviceSynced(synced);
    await stub.markKindsDrained({
      kinds: bothKinds,
      expectedEpoch: 0,
      nowMs: now,
    });
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: true,
      remotePaused: false,
    });
    expect(await stub.getCachedDevice(pull.installationId)).toEqual({
      deviceId,
      deviceInstallId,
    });
    expect(
      await stub.checkIdlePull({ ...pull, fingerprint: "synthetic-v2" }),
    ).toMatchObject({ skip: false });
    expect(
      await stub.checkIdlePull({
        ...pull,
        nowMs: now + COMPANION_DEVICE_SYNC_MS,
      }),
    ).toMatchObject({ skip: false });

    // A paused device answers idle even while work may exist.
    await stub.recordDeviceSynced({ ...synced, remotePaused: true });
    await stub.ring();
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: true,
      remotePaused: true,
    });

    // A Device edit forgets every synced row, including one written by a
    // pull that read the row before the edit.
    await stub.invalidateDevices();
    await stub.recordDeviceSynced(synced);
    expect(await stub.getCachedDevice(pull.installationId)).toBeNull();
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: false,
      workEpoch: 1,
      deviceGeneration: 1,
    });
  });
});
