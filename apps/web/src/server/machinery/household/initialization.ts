import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import baseline from "./migrations/20261205000000_baseline/migration.sql?raw";
import coordinatorSlots from "./migrations/20261205000001_coordinator_slots/migration.sql?raw";
import ship4Scheduler from "./migrations/20261205000002_ship4_scheduler/migration.sql?raw";
import dirtySeqHourlyMailAndParkedGates from "./migrations/20261206000000_dirty_seq_hourly_mail_and_parked_gates/migration.sql?raw";
import dirtySignalClassSeqs from "./migrations/20261207000000_dirty_signal_class_seqs/migration.sql?raw";
import passFundingWoken from "./migrations/20261208000000_pass_funding_woken/migration.sql?raw";

export async function initializeHouseholdMachinery(
  storage: DurableObjectStorage,
) {
  await migrate(drizzle(storage, { paramsInErrors: true }), {
    migrations: {
      "20261205000000_baseline": baseline,
      "20261205000001_coordinator_slots": coordinatorSlots,
      "20261205000002_ship4_scheduler": ship4Scheduler,
      "20261206000000_dirty_seq_hourly_mail_and_parked_gates":
        dirtySeqHourlyMailAndParkedGates,
      "20261207000000_dirty_signal_class_seqs": dirtySignalClassSeqs,
      "20261208000000_pass_funding_woken": passFundingWoken,
    },
  });
}
