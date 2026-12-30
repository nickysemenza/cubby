export const qualityDateValue = (value: Date | string) =>
  value instanceof Date ? value.getTime() : Date.parse(value);
