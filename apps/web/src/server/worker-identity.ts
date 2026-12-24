import identity from "../../worker-identity.json";

// Identity keys preserve literal types across JSON imports. Each record has one
// deployed name; its queue value is the existing checkout-local suffix.
function identityKey<T extends object>(record: T): keyof T & string {
  const keys = Object.keys(record);
  const key = keys[0];
  if (keys.length !== 1 || key === undefined || !Object.hasOwn(record, key))
    throw new Error("Worker identity must contain exactly one name");
  // SAFETY: validated own JSON key; Object.keys otherwise widens it to string.
  return key as keyof T & string;
}

export const QUEUE_NAMES = {
  background: identityKey(identity.queues.background),
  backgroundDlq: identityKey(identity.queues.backgroundDlq),
  telemetry: identityKey(identity.queues.telemetry),
};

export const CRON_SCHEDULES = {
  mailCheck: identityKey(identity.crons.mailCheck),
};

export function localQueueNames(devId: string) {
  const workerName = `cubby-dev-${devId}`;
  return {
    background: `${workerName}-${identity.queues.background[QUEUE_NAMES.background]}`,
    backgroundDlq: `${workerName}-${identity.queues.backgroundDlq[QUEUE_NAMES.backgroundDlq]}`,
    telemetry: `${workerName}-${identity.queues.telemetry[QUEUE_NAMES.telemetry]}`,
  };
}
