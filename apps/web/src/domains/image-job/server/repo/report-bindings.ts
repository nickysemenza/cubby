import { imageJobAttemptsReport } from "~/domains/image-job/server/repo/report-image-job";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "imageJob.attempts": reportBuilder(imageJobAttemptsReport),
};
