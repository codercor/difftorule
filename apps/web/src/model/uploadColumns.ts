import { INPUT_LIMITS } from "difftorule-core";

export interface ColumnSelection {
  readonly keyColumns: string[];
  readonly targetColumns: string[];
  readonly predictorColumns: string[];
}

/** Alignment needs a key in both tables. New columns are candidates for discovery. */
export function uploadColumns(before: readonly string[], after: readonly string[]) {
  const original = new Set(before);
  const keyOptions = after.filter((col) => original.has(col));
  if (keyOptions.length === 0) {
    return { keyOptions, defaults: { keyColumns: [], targetColumns: [], predictorColumns: [] } };
  }

  const keyColumns = keyOptions.slice(0, 1);
  const added = after.filter((col) => !original.has(col));
  const last = after.at(-1);
  const targetColumns =
    added.length > 0
      ? added.slice(0, INPUT_LIMITS.MAX_TARGET_COLUMNS)
      : last !== undefined && !keyColumns.includes(last)
        ? [last]
        : [];
  const predictorColumns = keyOptions
    .filter((col) => !keyColumns.includes(col) && !targetColumns.includes(col))
    .slice(0, INPUT_LIMITS.MAX_PREDICTOR_COLUMNS);

  return { keyOptions, defaults: { keyColumns, targetColumns, predictorColumns } };
}
