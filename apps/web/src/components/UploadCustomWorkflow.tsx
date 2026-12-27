import { useMemo, useState, type DragEvent } from "react";
import { INPUT_LIMITS, type EvidenceNote, type TableData } from "difftorule-core";
import {
  readUploadedSpreadsheet,
  type ParsedXlsxSheet,
  type UploadedSpreadsheet,
} from "../utils/spreadsheet";
import { uploadColumns, type ColumnSelection } from "../model/uploadColumns";
import type { EngineWorkerClient } from "../worker/client";
import type { ParsedScenarioBundle } from "../worker/protocol";

interface LoadedSlotState {
  readonly fileName: string;
  readonly spreadsheet: UploadedSpreadsheet;
  readonly selectedSheetName: string;
  readonly table: TableData;
}

export interface CustomRunPayload {
  readonly bundle: ParsedScenarioBundle;
  readonly keyColumns: readonly string[];
  readonly targetColumns: readonly string[];
  readonly predictorColumns: readonly string[];
}

interface UploadCustomWorkflowProps {
  readonly client: EngineWorkerClient;
  readonly onRunDiscovery: (payload: CustomRunPayload) => Promise<void>;
  readonly busy: boolean;
}

function getActiveSheet(
  spreadsheet: UploadedSpreadsheet,
  sheetName: string,
): ParsedXlsxSheet | null {
  if (spreadsheet.kind !== "xlsx") return null;
  return (
    spreadsheet.sheets.find((s) => s.name === sheetName) ??
    spreadsheet.sheets[0] ??
    null
  );
}

export function UploadCustomWorkflow({
  client,
  onRunDiscovery,
  busy,
}: UploadCustomWorkflowProps) {
  const [beforeSlot, setBeforeSlot] = useState<LoadedSlotState | null>(null);
  const [afterSlot, setAfterSlot] = useState<LoadedSlotState | null>(null);
  const [nextSlot, setNextSlot] = useState<LoadedSlotState | null>(null);
  const [notesFileName, setNotesFileName] = useState<string | null>(null);
  const [notes, setNotes] = useState<readonly EvidenceNote[]>([]);
  const [parseError, setParseError] = useState<string | null>(null);

  const [selection, setSelection] = useState<ColumnSelection | null>(null);
  const availableColumns = afterSlot?.table.columns ?? beforeSlot?.table.columns ?? [];
  const { keyOptions, defaults } = uploadColumns(beforeSlot?.table.columns ?? [], availableColumns);
  const current = selection ?? defaults;
  const { keyColumns, targetColumns, predictorColumns } = current;

  const loadBefore = (slot: LoadedSlotState): void => {
    setBeforeSlot(slot);
    setSelection(null);
  };

  const loadAfter = (slot: LoadedSlotState): void => {
    setAfterSlot(slot);
    setSelection(null);
  };

  const parseSlot = async (
    file: File,
    cycleId: string,
    setter: (slot: LoadedSlotState) => void,
  ): Promise<void> => {
    setParseError(null);
    try {
      const spreadsheet = await readUploadedSpreadsheet(file);
      let selectedSheetName = "";
      let table: TableData;

      if (spreadsheet.kind === "csv") {
        table = await client.parseTable({
          source: { format: "csv", csvText: spreadsheet.csvText },
          cycleId,
          epistemicTag: "observed",
        });
      } else {
        const firstSheet = spreadsheet.sheets[0];
        if (firstSheet === undefined) {
          throw new Error("Workbook has no sheets.");
        }
        selectedSheetName = firstSheet.name;
        table = await client.parseTable({
          source: {
            format: "rows",
            columns: firstSheet.columns,
            rows: firstSheet.rows,
          },
          cycleId,
          epistemicTag: "observed",
        });
      }

      setter({
        fileName: file.name,
        spreadsheet,
        selectedSheetName,
        table,
      });
    } catch (err: unknown) {
      setParseError(err instanceof Error ? err.message : "Failed to parse spreadsheet.");
    }
  };

  const handleSheetChange = async (
    slot: LoadedSlotState,
    sheetName: string,
    cycleId: string,
    setter: (next: LoadedSlotState) => void,
  ): Promise<void> => {
    const sheet = getActiveSheet(slot.spreadsheet, sheetName);
    if (sheet === null) return;
    setParseError(null);
    try {
      const table = await client.parseTable({
        source: { format: "rows", columns: sheet.columns, rows: sheet.rows },
        cycleId,
        epistemicTag: "observed",
      });
      setter({
        ...slot,
        selectedSheetName: sheet.name,
        table,
      });
    } catch (err: unknown) {
      setParseError(err instanceof Error ? err.message : "Failed to read selected sheet.");
    }
  };

  const handleNotesUpload = async (file: File): Promise<void> => {
    setParseError(null);
    try {
      const csvText = await file.text();
      const parsedNotes = await client.parseNotes({ csvText });
      setNotesFileName(file.name);
      setNotes(parsedNotes);
    } catch (err: unknown) {
      setParseError(err instanceof Error ? err.message : "Failed to parse notes CSV.");
    }
  };

  const toggleColumn = (
    col: string,
    list: string[],
    maxCount: number,
    setter: (next: string[]) => void,
    disallowed: readonly string[] = [],
  ): void => {
    if (disallowed.includes(col)) return;
    if (list.includes(col)) {
      setter(list.filter((c) => c !== col));
      return;
    }
    if (list.length >= maxCount) return;
    setter([...list, col]);
  };

  const validationIssue = useMemo(() => {
    if (beforeSlot === null || afterSlot === null) {
      return "Choose the original and edited files to begin.";
    }
    if (keyOptions.length === 0) {
      return "The original and edited files need a matching column name to align rows.";
    }
    if (keyColumns.length === 0) {
      return "Select one to three key columns.";
    }
    if (targetColumns.length === 0) {
      return "Select one to three target columns.";
    }
    if (predictorColumns.length === 0) {
      return "Select one to eight predictor columns.";
    }
    const overlap = targetColumns.find((t) => keyColumns.includes(t));
    if (overlap !== undefined) {
      return `Column "${overlap}" cannot be both a Key and a Target.`;
    }
    return null;
  }, [afterSlot, beforeSlot, keyColumns, keyOptions.length, predictorColumns.length, targetColumns]);

  const handleDropFile = (
    event: DragEvent<HTMLDivElement>,
    onFile: (file: File) => void,
  ): void => {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file !== undefined) {
      onFile(file);
    }
  };

  const handleRun = (): void => {
    if (beforeSlot === null || afterSlot === null || validationIssue !== null) return;
    const bundle: ParsedScenarioBundle = {
      trainCycles: [
        {
          cycleId: beforeSlot.table.cycleId,
          rawTable: beforeSlot.table,
          finalTable: afterSlot.table,
        },
      ],
      nextCycleRawTable: nextSlot?.table ?? beforeSlot.table,
      nextCycleNotes: notes,
    };

    void onRunDiscovery({
      bundle,
      keyColumns,
      targetColumns,
      predictorColumns,
    });
  };

  return (
    <section className="wb-panel" aria-labelledby="upload-title">
      <div className="wb-panel-header">
        <div className="wb-panel-title-group">
          <div>
            <h2 id="upload-title" className="wb-panel-title">
              Import spreadsheets
            </h2>
            <p className="wb-panel-subtitle">
              Choose a UTF-8 CSV file with commas or semicolons, or an XLSX workbook.
              CSV identifiers and decimal commas stay as text. Use decimal points for numeric rules.
            </p>
          </div>
        </div>
        <span className="wb-local-pill">Local parsing</span>
      </div>

      <div className="wb-panel-body">
        {parseError !== null && (
          <div className="wb-error-banner" role="alert">
            <span>{parseError}</span>
          </div>
        )}

        <div className="wb-upload-grid">
          <div
            className={`wb-dropzone${beforeSlot !== null ? " has-file" : ""}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) =>
              handleDropFile(e, (file) => {
                void parseSlot(file, "custom-train-1", loadBefore);
              })
            }
          >
            <label htmlFor="file-0">Original spreadsheet</label>
            <input id="file-0"
              type="file"
              accept=".csv,.xlsx,.xlsm"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) {
                  void parseSlot(file, "custom-train-1", loadBefore);
                }
              }}
            />
            {beforeSlot !== null && (
              <div style={{ fontSize: "12px" }}>
                <div className="mono">
                  {beforeSlot.fileName} · {beforeSlot.table.rows.length} rows ×{" "}
                  {beforeSlot.table.columns.length} cols
                </div>
                {beforeSlot.spreadsheet.kind === "xlsx" &&
                  beforeSlot.spreadsheet.sheets.length > 1 && (
                    <div style={{ marginTop: "6px" }}>
                      <label className="wb-field-label" htmlFor="before-sheet">
                        Sheet:
                      </label>{" "}
                      <select
                        id="before-sheet"
                        className="wb-select"
                        value={beforeSlot.selectedSheetName}
                        onChange={(e) => {
                          void handleSheetChange(
                            beforeSlot,
                            e.target.value,
                            "custom-train-1",
                            loadBefore,
                          );
                        }}
                      >
                        {beforeSlot.spreadsheet.sheets.map((s) => (
                          <option key={s.name} value={s.name}>
                            {s.name} ({s.rows.length} rows)
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div
            className={`wb-dropzone${afterSlot !== null ? " has-file" : ""}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) =>
              handleDropFile(e, (file) => {
                void parseSlot(file, "custom-train-1", loadAfter);
              })
            }
          >
            <label htmlFor="file-1">Edited spreadsheet</label>
            <input id="file-1"
              type="file"
              accept=".csv,.xlsx,.xlsm"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) {
                  void parseSlot(file, "custom-train-1", loadAfter);
                }
              }}
            />
            {afterSlot !== null && (
              <div style={{ fontSize: "12px" }}>
                <div className="mono">
                  {afterSlot.fileName} · {afterSlot.table.rows.length} rows ×{" "}
                  {afterSlot.table.columns.length} cols
                </div>
                {afterSlot.spreadsheet.kind === "xlsx" &&
                  afterSlot.spreadsheet.sheets.length > 1 && (
                    <div style={{ marginTop: "6px" }}>
                      <label className="wb-field-label" htmlFor="after-sheet">
                        Sheet:
                      </label>{" "}
                      <select
                        id="after-sheet"
                        className="wb-select"
                        value={afterSlot.selectedSheetName}
                        onChange={(e) => {
                          void handleSheetChange(
                            afterSlot,
                            e.target.value,
                            "custom-train-1",
                            loadAfter,
                          );
                        }}
                      >
                        {afterSlot.spreadsheet.sheets.map((s) => (
                          <option key={s.name} value={s.name}>
                            {s.name} ({s.rows.length} rows)
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div
            className={`wb-dropzone${nextSlot !== null ? " has-file" : ""}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) =>
              handleDropFile(e, (file) => {
                void parseSlot(file, "custom-next-cycle", setNextSlot);
              })
            }
          >
            <label htmlFor="file-2">Next spreadsheet (optional)</label>
            <input id="file-2"
              type="file"
              accept=".csv,.xlsx,.xlsm"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) {
                  void parseSlot(file, "custom-next-cycle", setNextSlot);
                }
              }}
            />
            {nextSlot !== null ? (
              <div style={{ fontSize: "12px" }}>
                <div className="mono">
                  {nextSlot.fileName} · {nextSlot.table.rows.length} rows
                </div>
                {nextSlot.spreadsheet.kind === "xlsx" &&
                  nextSlot.spreadsheet.sheets.length > 1 && (
                    <div style={{ marginTop: "6px" }}>
                      <label className="wb-field-label" htmlFor="next-sheet">
                        Sheet:
                      </label>{" "}
                      <select
                        id="next-sheet"
                        className="wb-select"
                        value={nextSlot.selectedSheetName}
                        onChange={(e) => {
                          void handleSheetChange(
                            nextSlot,
                            e.target.value,
                            "custom-next-cycle",
                            setNextSlot,
                          );
                        }}
                      >
                        {nextSlot.spreadsheet.sheets.map((s) => (
                          <option key={s.name} value={s.name}>
                            {s.name} ({s.rows.length} rows)
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
              </div>
            ) : (
              <span style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                Leave blank to test the rules on the original file.
              </span>
            )}
          </div>

          <div
            className={`wb-dropzone${notesFileName !== null ? " has-file" : ""}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) =>
              handleDropFile(e, (file) => {
                void handleNotesUpload(file);
              })
            }
          >
            <label htmlFor="file-3">Notes CSV (optional)</label>
            <input id="file-3"
              type="file"
              accept=".csv"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) {
                  void handleNotesUpload(file);
                }
              }}
            />
            {notesFileName !== null ? (
              <div className="mono" style={{ fontSize: "12px" }}>
                {notesFileName} · {notes.length} note(s)
              </div>
            ) : (
              <span style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                Headers: <span className="mono">evidence_id, business_key, timestamp, source, text</span>
              </span>
            )}
          </div>
        </div>

        {availableColumns.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div>
              <div className="wb-field-label" style={{ marginBottom: "6px" }}>
                Key columns ({keyColumns.length}/{INPUT_LIMITS.MAX_KEY_COLUMNS})
              </div>
              <div className="wb-chip-grid">
                {keyOptions.map((col) => {
                  const selected = keyColumns.includes(col);
                  return (
                    <button
                      key={`k-${col}`}
                      type="button"
                      aria-pressed={selected} className={`wb-col-chip${selected ? " is-selected" : ""}`}
                      onClick={() => {
                        toggleColumn(
                          col,
                          keyColumns,
                          INPUT_LIMITS.MAX_KEY_COLUMNS,
                          (next) => setSelection({
                            ...current,
                            keyColumns: next,
                            targetColumns: targetColumns.filter((t) => !next.includes(t)),
                          }),
                        );
                      }}
                    >
                      {col}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="wb-field-label" style={{ marginBottom: "6px" }}>
                Target columns ({targetColumns.length}/{INPUT_LIMITS.MAX_TARGET_COLUMNS})
              </div>
              <div className="wb-chip-grid">
                {availableColumns.map((col) => {
                  const selected = targetColumns.includes(col);
                  const isKey = keyColumns.includes(col);
                  return (
                    <button
                      key={`t-${col}`}
                      type="button"
                      disabled={isKey}
                      aria-pressed={selected} className={`wb-col-chip${selected ? " is-selected" : ""}`}
                      onClick={() =>
                        toggleColumn(
                          col,
                          targetColumns,
                          INPUT_LIMITS.MAX_TARGET_COLUMNS,
                          (next) => setSelection({ ...current, targetColumns: next }),
                          keyColumns,
                        )
                      }
                    >
                      {col}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="wb-field-label" style={{ marginBottom: "6px" }}>
                Predictor columns ({predictorColumns.length}/{INPUT_LIMITS.MAX_PREDICTOR_COLUMNS})
              </div>
              <div className="wb-chip-grid">
                {availableColumns.map((col) => {
                  const selected = predictorColumns.includes(col);
                  return (
                    <button
                      key={`p-${col}`}
                      type="button"
                      aria-pressed={selected} className={`wb-col-chip${selected ? " is-selected" : ""}`}
                      onClick={() =>
                        toggleColumn(
                          col,
                          predictorColumns,
                          INPUT_LIMITS.MAX_PREDICTOR_COLUMNS,
                          (next) => setSelection({ ...current, predictorColumns: next }),
                        )
                      }
                    >
                      {col}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <div className="wb-toolbar">
          <span style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
            {validationIssue ??
              `Ready: ${keyColumns.join("+")} → [${targetColumns.join(", ")}] using ${predictorColumns.length} predictor(s).`}
          </span>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            disabled={busy || validationIssue !== null}
            onClick={handleRun}
          >
            {busy ? "Finding rules…" : "Find rules"}
          </button>
        </div>
      </div>
    </section>
  );
}
