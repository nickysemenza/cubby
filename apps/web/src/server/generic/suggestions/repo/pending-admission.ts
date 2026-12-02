export type SuggestionRecordSelection = {
  entity?: string;
  records?: readonly { code: string; entity: string; id: string }[];
};
