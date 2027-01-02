import type { JSX } from "react";

import type { Result } from "~/lib/result-types";

export const renderValueOrError = <T, E = string>(
  result: Result<T, E>,
  renderValue: (value: T) => JSX.Element | string,
) => {
  if (result.isOk()) {
    return renderValue(result.value);
  }
  return (
    <div role="alert" className="text-sm text-destructive">
      {String(result.error)}
    </div>
  );
};
