/**
 * Kernel vocabulary inlined as SQL constants from its schema tuples, so a
 * repeated expression keeps identical text and no literal drifts from the
 * shared values.
 */
import { askState } from "@cubby/schemas/kernel/machinery";
import { kernelStage } from "@cubby/schemas/kernel/stage";

import { sqlEnumConstant } from "~/server/db/sql-enum";

import { isIncludedAskRoute } from "./define";

/** Only these transports can repeat a send without spending money or prepaid credit. */
export const NO_COST_ASK_ROUTES = ["apple_device", "workers_ai"] as const;

export const noCostAskRoute = (route: string | null) =>
  isIncludedAskRoute(route) &&
  (route === NO_COST_ASK_ROUTES[0] || route === NO_COST_ASK_ROUTES[1])
    ? route
    : null;

export const ASK = {
  queued: sqlEnumConstant(askState, "queued"),
  sent: sqlEnumConstant(askState, "sent"),
  answered: sqlEnumConstant(askState, "answered"),
  unknown: sqlEnumConstant(askState, "unknown"),
};

export const STAGE = {
  ended: sqlEnumConstant(kernelStage, "ended"),
  stuck: sqlEnumConstant(kernelStage, "stuck"),
  working: sqlEnumConstant(kernelStage, "working"),
  needsYou: sqlEnumConstant(kernelStage, "needs_you"),
  waiting: sqlEnumConstant(kernelStage, "waiting"),
  done: sqlEnumConstant(kernelStage, "done"),
};

/** The `AskScope` kind of a Run that waits on an ask with no scope. */
export const RUN_WAITER = "run";

/** Diagnostic written when a Worker cannot dispatch a stored Ask feature. */
export const UNREGISTERED_ASK_KIND = "Unregistered Ask kind: ";

/** The `AskScope` kind of a record that waits on an ask outside any scope. */
export const RECORD_WAITER = "record";

/** The `AskScope` kind of a pass that waits on an ask, keyed `name:key`. */
export const PASS_WAITER = "pass";
