export const boundedText = (
  value: string,
  max: number,
  separator = "\n",
): string =>
  value.length > max ? `${value.slice(0, max)}${separator}[truncated]` : value;
