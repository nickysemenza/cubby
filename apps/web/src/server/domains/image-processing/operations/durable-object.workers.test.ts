import { COMPANION_DEVICE_SYNC_MS } from "@cubby/shared/client-constants";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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
    const now = Date.now();
    expect(await greeting(stub)).toEqual(ring);

    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 0 });
    expect(await greeting(stub)).toEqual(ready);

    // A ring between a pull's epoch read and its empty claim keeps the kind open.
    await stub.ring("describe_image");
    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 0 });
    expect(await greeting(stub)).toEqual(ring);

    // An unavailable cutout reopens subject_lift without ringing.
    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 1 });
    await stub.markWorkAvailable("subject_lift");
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
  });

  it("answers a synced device's idle pull until its hello, age or Device rows change", async () => {
    const stub = env.IMAGE_PROCESSING.getByName(crypto.randomUUID());
    const now = Date.now();
    const deviceId = crypto.randomUUID();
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
      fingerprint: pull.fingerprint,
      remotePaused: false,
      automaticWork: true,
      deviceGeneration: 0,
      nowMs: now,
    };
    await stub.recordDeviceSynced(synced);
    await stub.markKindsDrained({ kinds: bothKinds, expectedEpoch: 0 });
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: true,
      remotePaused: false,
    });
    expect(await stub.getCachedDeviceId(pull.installationId)).toBe(deviceId);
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
    await stub.markWorkAvailable();
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: true,
      remotePaused: true,
    });

    // A Device edit forgets every synced row, including one written by a
    // pull that read the row before the edit.
    await stub.invalidateDevices();
    await stub.recordDeviceSynced(synced);
    expect(await stub.getCachedDeviceId(pull.installationId)).toBeNull();
    expect(await stub.checkIdlePull(pull)).toEqual({
      skip: false,
      workEpoch: 1,
      deviceGeneration: 1,
    });
  });
});
