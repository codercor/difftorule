import Papa from "papaparse";
import { EvidenceNoteSchema } from "./schemas.js";
import {
  INPUT_LIMITS,
  parseColumnName,
  parseCycleId,
  type ColumnName,
  type EvidenceEpistemicTag,
  type EvidenceNote,
  type TableData,
  type TableRow,
} from "./types.js";

type NoteField = "evidenceId" | "businessKey" | "timestamp" | "source" | "text";

const NOTE_HEADER_MAP: Readonly<Record<string, NoteField>> = {
  evidence_id: "evidenceId",
  evidenceid: "evidenceId",
  business_key: "businessKey",
  businesskey: "businessKey",
  timestamp: "timestamp",
  source: "source",
  text: "text",
};

const REQUIRED_NOTE_FIELDS: readonly NoteField[] = [
  "evidenceId",
  "businessKey",
  "timestamp",
  "source",
  "text",
];

function stripBom(csvText: string): string {
  return csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
}

function parseRawCsvMatrix(csvText: string): readonly (readonly string[])[] {
  const cleaned = stripBom(csvText);
  const options = {
    header: false,
    skipEmptyLines: "greedy",
    dynamicTyping: false,
  } as const;
  let parsed = Papa.parse<string[]>(cleaned, options);

  // A short, ragged semicolon CSV can defeat detection and fall back to a
  // comma, flattening every row to one cell. Only use a semicolon fallback
  // when the header really has multiple fields under that delimiter.
  if (parsed.errors.some((e) => e.code === "UndetectableDelimiter")
      && parsed.data[0]?.some((cell) => cell.includes(";"))) {
    const semicolon = Papa.parse<string[]>(cleaned, { ...options, delimiter: ";" });
    if ((semicolon.data[0]?.length ?? 0) > 1) {
      parsed = semicolon;
    }
  }

  const fatalErrors = parsed.errors.filter((e) => e.code !== "UndetectableDelimiter");
  if (fatalErrors.length > 0) {
    const first = fatalErrors[0];
    const rowContext = first?.row !== undefined ? ` at row ${first.row}` : "";
    throw new Error(`CSV parse error${rowContext}: ${first?.message ?? "Unknown parse error"}`);
  }

  return parsed.data.map((row) => row.map((cell) => String(cell)));
}

function validateHeaders(rawHeaders: readonly string[]): readonly ColumnName[] {
  if (rawHeaders.length === 0) {
    throw new Error("Table must contain at least one column");
  }
  if (rawHeaders.length > INPUT_LIMITS.MAX_COLUMNS) {
    throw new Error(
      `Column count ${rawHeaders.length} exceeds limit of ${INPUT_LIMITS.MAX_COLUMNS}`,
    );
  }

  const seen = new Set<ColumnName>();
  const columns: ColumnName[] = [];
  for (const raw of rawHeaders) {
    const col = parseColumnName(raw.trim());
    if (seen.has(col)) {
      throw new Error(`Duplicate column header: "${col}"`);
    }
    seen.add(col);
    columns.push(col);
  }
  return columns;
}

export function parseCsvTable(options: {
  csvText: string;
  cycleId: string;
  epistemicTag: EvidenceEpistemicTag;
}): TableData {
  const cycleId = parseCycleId(options.cycleId);
  const matrix = parseRawCsvMatrix(options.csvText);
  const [headerRow, ...dataRows] = matrix;

  if (headerRow === undefined) {
    throw new Error("CSV input is empty or missing a header row");
  }

  const columns = validateHeaders(headerRow);
  if (dataRows.length > INPUT_LIMITS.MAX_ROWS) {
    throw new Error(
      `Row count ${dataRows.length} exceeds limit of ${INPUT_LIMITS.MAX_ROWS}`,
    );
  }

  const rows: TableRow[] = dataRows.map((rawRow, rowIndex) => {
    if (rawRow.length !== columns.length) {
      throw new Error(
        `CSV row ${rowIndex + 1} has ${rawRow.length} columns; expected ${columns.length}`,
      );
    }
    const cells: Record<string, string> = {};
    for (let colIdx = 0; colIdx < columns.length; colIdx += 1) {
      const col = columns[colIdx];
      if (col !== undefined) {
        cells[col] = rawRow[colIdx] ?? "";
      }
    }
    return { rowIndex, cells };
  });

  return {
    cycleId,
    columns,
    rows,
    epistemicTag: options.epistemicTag,
  };
}

export function parseNotesCsv(csvText: string): readonly EvidenceNote[] {
  const matrix = parseRawCsvMatrix(csvText);
  const [headerRow, ...dataRows] = matrix;
  if (headerRow === undefined) {
    return [];
  }

  if (dataRows.length > INPUT_LIMITS.MAX_ROWS) {
    throw new Error(
      `Notes row count ${dataRows.length} exceeds limit of ${INPUT_LIMITS.MAX_ROWS}`,
    );
  }

  const fieldIndex = new Map<NoteField, number>();
  for (let i = 0; i < headerRow.length; i += 1) {
    const rawHeader = (headerRow[i] ?? "").trim().toLowerCase();
    const mapped = NOTE_HEADER_MAP[rawHeader];
    if (mapped !== undefined) {
      if (fieldIndex.has(mapped)) {
        throw new Error(`Duplicate notes column for "${mapped}"`);
      }
      fieldIndex.set(mapped, i);
    }
  }

  for (const field of REQUIRED_NOTE_FIELDS) {
    if (!fieldIndex.has(field)) {
      throw new Error(`Notes CSV is missing required column "${field}"`);
    }
  }

  const evidenceIdIdx = fieldIndex.get("evidenceId");
  const businessKeyIdx = fieldIndex.get("businessKey");
  const timestampIdx = fieldIndex.get("timestamp");
  const sourceIdx = fieldIndex.get("source");
  const textIdx = fieldIndex.get("text");

  if (
    evidenceIdIdx === undefined ||
    businessKeyIdx === undefined ||
    timestampIdx === undefined ||
    sourceIdx === undefined ||
    textIdx === undefined
  ) {
    throw new Error("Notes CSV header mapping incomplete");
  }

  return dataRows.map((row, rowIndex) => {
    if (row.length !== headerRow.length) {
      throw new Error(
        `Notes CSV row ${rowIndex + 1} has ${row.length} columns; expected ${headerRow.length}`,
      );
    }
    return EvidenceNoteSchema.parse({
      evidenceId: row[evidenceIdIdx] ?? "",
      businessKey: row[businessKeyIdx] ?? "",
      timestamp: row[timestampIdx] ?? "",
      source: row[sourceIdx] ?? "",
      text: row[textIdx] ?? "",
    });
  });
}

export function tableFromRows(options: {
  cycleId: string;
  columns: readonly string[];
  rows: readonly Readonly<Record<string, string>>[];
  epistemicTag: EvidenceEpistemicTag;
}): TableData {
  const cycleId = parseCycleId(options.cycleId);
  const columns = validateHeaders(options.columns);

  if (options.rows.length > INPUT_LIMITS.MAX_ROWS) {
    throw new Error(
      `Row count ${options.rows.length} exceeds limit of ${INPUT_LIMITS.MAX_ROWS}`,
    );
  }

  const rows: TableRow[] = options.rows.map((rawRow, rowIndex) => {
    const cells: Record<string, string> = {};
    for (const col of columns) {
      const value = rawRow[col];
      cells[col] = typeof value === "string" ? value : "";
    }
    return { rowIndex, cells };
  });

  return {
    cycleId,
    columns,
    rows,
    epistemicTag: options.epistemicTag,
  };
}

function validateColumnSelection(
  rawColumns: readonly string[],
  maxCount: number,
  roleLabel: string,
  availableColumns: ReadonlySet<ColumnName>,
): readonly ColumnName[] {
  if (rawColumns.length > maxCount) {
    throw new Error(
      `${roleLabel} column count ${rawColumns.length} exceeds limit of ${maxCount}`,
    );
  }

  const seen = new Set<ColumnName>();
  const validated: ColumnName[] = [];
  for (const raw of rawColumns) {
    const col = parseColumnName(raw.trim());
    if (!availableColumns.has(col)) {
      throw new Error(`Selected ${roleLabel} column "${col}" does not exist in table`);
    }
    if (seen.has(col)) {
      throw new Error(`Duplicate ${roleLabel} column "${col}"`);
    }
    seen.add(col);
    validated.push(col);
  }
  return validated;
}

export function validateSelectionContract(options: {
  table: TableData;
  keyColumns: readonly string[];
  targetColumns?: readonly string[];
  predictorColumns?: readonly string[];
}): {
  keys: readonly [ColumnName, ...ColumnName[]];
  targets: readonly ColumnName[];
  predictors: readonly ColumnName[];
} {
  const availableColumns = new Set<ColumnName>(options.table.columns);
  const keyList = validateColumnSelection(
    options.keyColumns,
    INPUT_LIMITS.MAX_KEY_COLUMNS,
    "key",
    availableColumns,
  );
  const [firstKey, ...restKeys] = keyList;
  if (firstKey === undefined) {
    throw new Error("At least one key column must be selected");
  }
  const keys: readonly [ColumnName, ...ColumnName[]] = [firstKey, ...restKeys];

  const targets = validateColumnSelection(
    options.targetColumns ?? [],
    INPUT_LIMITS.MAX_TARGET_COLUMNS,
    "target",
    availableColumns,
  );
  const predictors = validateColumnSelection(
    options.predictorColumns ?? [],
    INPUT_LIMITS.MAX_PREDICTOR_COLUMNS,
    "predictor",
    availableColumns,
  );

  const keySet = new Set<ColumnName>(keys);
  for (const target of targets) {
    if (keySet.has(target)) {
      throw new Error(`Key column "${target}" cannot also be a target column`);
    }
  }

  return { keys, targets, predictors };
}
