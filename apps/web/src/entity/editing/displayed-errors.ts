import { useEffect } from "react";
import type { Control, FieldValues } from "react-hook-form";

const displayed = new WeakMap<object, Map<string, number>>();

/**
 * Marks that this editor shows the form error at `path` itself, though no
 * registered control sits at that path (a whole-object editor, an unchosen
 * variant). The edit banner then leaves that error beside the editor.
 */
export function useDisplaysFieldError<T extends FieldValues>(
  control: Control<T>,
  path: string,
) {
  useEffect(() => {
    const paths = displayed.get(control) ?? new Map<string, number>();
    displayed.set(control, paths);
    paths.set(path, (paths.get(path) ?? 0) + 1);
    return () => {
      const count = (paths.get(path) ?? 1) - 1;
      if (count > 0) paths.set(path, count);
      else paths.delete(path);
    };
  }, [control, path]);
}

/** Whether a mounted editor declared that it shows the error at `path`. */
export function displaysFieldError<T extends FieldValues>(
  control: Control<T>,
  path: string,
): boolean {
  return displayed.get(control)?.has(path) === true;
}
