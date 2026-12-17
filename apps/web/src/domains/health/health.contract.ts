import * as h from "@cubby/schemas/health";

import { defineContract, mutation, query } from "~/contracts/define";

export const healthContract = defineContract(
  "health",
  {
    status: query({
      native: { method: "healthStatus" },
      input: h.healthScope,
      output: h.healthStatus,
      note: "Inspect Health sync coverage and this installation's connection.",
    }),
    series: query({
      native: { method: "healthSeries" },
      input: h.healthSeriesInput,
      output: h.healthSeriesOut,
      note: "Chart daily readings from the shared Health archive.",
    }),
    browse: query({
      native: { method: "browseHealth" },
      exposure: "capability",
      input: h.healthBrowse,
      output: h.healthPage,
      description:
        "Read a page of shared health measurements from the household Health archive.",
    }),
    detail: query({
      native: { method: "healthDetail" },
      exposure: "capability",
      input: h.healthDetail,
      output: h.healthDetailOut,
      description:
        "Read one health sample detail part from the household Health archive.",
    }),
    connect: mutation({
      native: { method: "connectHealth" },
      input: h.healthConsent,
      output: h.healthAck,
      note: "Connect this member's Health store for shared household health tracking.",
    }),
    disconnect: mutation({
      native: { method: "disconnectHealth" },
      input: h.healthDisconnect,
      output: h.healthAck,
      note: "Disconnect all of this member's installations and optionally erase the archive.",
    }),
    progress: mutation({
      native: { method: "reportHealthProgress" },
      input: h.healthProgress,
      output: h.healthAck,
      note: "Report HealthKit coverage without sending sample values.",
    }),
    ingest: mutation({
      native: { method: "ingestHealth" },
      input: h.healthBatch,
      output: h.healthAck,
      note: "Commit an authorized page of HealthKit changes.",
    }),
    stage: mutation({
      native: { method: "stageHealthPart" },
      input: h.healthPart,
      output: h.healthAck,
      note: "Stage a part of a large HealthKit series before committing its sample.",
    }),
  },
  { exposure: "view", readPolicy: "strong", mcpToolGroup: "health" },
);
