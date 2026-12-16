// Types only: the global worker-environment.d.ts reaches this file through
// worker-bindings.ts, so it imports nothing.

/** The device-lane kinds a companion claims through `imageProcessing.pull`. */
export type CompanionWorkKind = "subject_lift" | "describe_image";

/** Whether a pull can answer from the doorbell's state without PostgreSQL. */
export type CompanionIdlePull =
  | { skip: true; remotePaused: boolean }
  | { skip: false; workEpoch: number; deviceGeneration: number };

/** Cached Device + DeviceInstall UUID pair stored in the companion doorbell. */
export type CachedDeviceIdentity = {
  deviceId: string;
  deviceInstallId: string;
};

/**
 * The doorbell that tells companions claimable work may exist, and the
 * idle-pull state that lets an idle companion skip PostgreSQL.
 */
export interface ImageProcessingCompanionRpc {
  /**
   * Mark `kind` (every kind when omitted) available, then ring every
   * subscriber. Returns how many companion subscribers were reached.
   */
  ring(kind?: CompanionWorkKind): Promise<number>;
  /** `ring` without ringing: the next pull for `kind` reads PostgreSQL. */
  checkIdlePull(input: {
    installationId: string;
    fingerprint: string;
    automaticWork: boolean;
    capableKinds: readonly CompanionWorkKind[];
    nowMs?: number;
  }): Promise<CompanionIdlePull>;
  /** Ignored unless `deviceGeneration` is still current. */
  recordDeviceSynced(input: {
    installationId: string;
    deviceId: string;
    deviceInstallId: string;
    fingerprint: string;
    remotePaused: boolean;
    automaticWork: boolean;
    deviceGeneration: number;
    nowMs?: number;
  }): Promise<void>;
  /** Ignored unless `expectedEpoch` is still current, so a ring is never lost. */
  markKindsDrained(input: {
    kinds: readonly CompanionWorkKind[];
    expectedEpoch: number;
    nowMs?: number;
  }): Promise<void>;
  getCachedDevice(installationId: string): Promise<CachedDeviceIdentity | null>;
  /** Forget every synced device after a Device or DeviceInstall edit, merge, or deletion. */
  invalidateDevices(): Promise<void>;
}
