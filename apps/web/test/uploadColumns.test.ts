import { describe, expect, it } from "vitest";
import { uploadColumns } from "../src/model/uploadColumns";

describe("workbench upload columns", () => {
  it("keeps a prepended result column out of the alignment key", () => {
    const { keyOptions, defaults } = uploadColumns(["id", "region"], ["status", "id", "region"]);
    expect(keyOptions).toEqual(["id", "region"]);
    expect(defaults).toEqual({
      keyColumns: ["id"],
      targetColumns: ["status"],
      predictorColumns: ["region"],
    });
  });

  it("uses edited order for shared keys and excludes removed columns", () => {
    const { keyOptions, defaults } = uploadColumns(["old", "region", "id"], ["id", "status", "region"]);
    expect(keyOptions).toEqual(["id", "region"]);
    expect(defaults.keyColumns).toEqual(["id"]);
    expect(defaults.targetColumns).toEqual(["status"]);
  });

  it("leaves the key empty when there are no shared headers", () => {
    const { keyOptions, defaults } = uploadColumns(["sku", "group"], ["id", "name", "price"]);
    expect(keyOptions).toEqual([]);
    expect(defaults).toEqual({ keyColumns: [], targetColumns: [], predictorColumns: [] });
  });

  it("does not suggest extra result columns as predictors when the target limit is reached", () => {
    const { defaults } = uploadColumns(["id", "raw"], ["a", "b", "c", "d", "id", "raw"]);
    expect(defaults.targetColumns).toEqual(["a", "b", "c"]);
    expect(defaults.predictorColumns).toEqual(["raw"]);
  });

  it("retains the last-column fallback when no column was added", () => {
    expect(uploadColumns(["id", "input", "output"], ["id", "input", "output"]).defaults).toEqual({
      keyColumns: ["id"],
      targetColumns: ["output"],
      predictorColumns: ["input"],
    });
    expect(uploadColumns(["id"], ["id"]).defaults.targetColumns).toEqual([]);
  });
});
