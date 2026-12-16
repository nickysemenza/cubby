import { taskCollectionReport } from "~/domains/task/server/repo/report-task";

export const reportBindings = {
  collection: { "task.briefing": taskCollectionReport },
};
