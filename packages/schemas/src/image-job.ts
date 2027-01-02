import { activitySubmissionId } from "./activity";
import { imageJobFilterFields as imageJobBaseFilterFields } from "./generated/entity-contracts.imageJob.gen";
import { oneOrMany } from "./pagination";

export const imageJobFilterFields = {
  ...imageJobBaseFilterFields,
  /** Jobs that joined any of these submissions (`IPS-…`), including later retries. */
  submissionId: oneOrMany(activitySubmissionId).optional(),
};
