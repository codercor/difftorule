import { parseCsvTable } from "./ingest.js";
import { parseColumnName, type EvidenceEpistemicTag, type TableData, type TableRow } from "./types.js";

export interface NetSuiteSavedSearchOptions {
  readonly csvText: string;
  readonly cycleId: string;
  readonly epistemicTag: EvidenceEpistemicTag;
  /** Exact column names, so a grouped number in a key or memo stays untouched. */
  readonly currencyColumns: readonly string[];
}

function isAmount(text: string): boolean {
  const magnitude = text.startsWith("(") && text.endsWith(")")
    ? text.slice(1, -1)
    : text.replace(/^[+-]/, "");
  return /^\p{Sc}?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(magnitude);
}

// A label alone could be a business key. Require a sum and no other descriptive fields.
function isFooter(row: TableRow, currency: ReadonlySet<string>): boolean {
  let hasLabel = false;
  let hasAmount = false;
  for (const [column, value] of Object.entries(row.cells)) {
    const text = value.trim();
    if (!text) continue;
    if (currency.has(column)) {
      if (!isAmount(text)) return false;
      hasAmount = true;
    } else {
      if (hasLabel || !/^(?:subtotal|total|grand total):?$/i.test(text)) return false;
      hasLabel = true;
    }
  }
  return hasLabel && hasAmount;
}

export function normalizeNetSuiteSavedSearch(options: NetSuiteSavedSearchOptions): TableData {
  // Parse the whole export first so a malformed footer fails the same width check as any data row.
  const table = parseCsvTable(options);
  const currency = new Set<string>();
  for (const name of options.currencyColumns) {
    const column = parseColumnName(name.trim());
    if (!table.columns.includes(column)) throw new Error(`Unknown currency column: "${column}"`);
    if (currency.has(column)) throw new Error(`Duplicate currency column: "${column}"`);
    currency.add(column);
  }
  if (!currency.size) throw new Error("NetSuite requires at least one currency column");

  const rows = table.rows.map(row => {
    const cells = { ...row.cells };
    for (const column of currency) {
      const value = cells[column];
      if (value?.includes(",") && isAmount(value.trim())) cells[column] = value.replaceAll(",", "");
    }
    return { ...row, cells };
  });
  while (true) {
    const last = rows.at(-1);
    if (!last || !isFooter(last, currency)) break;
    rows.pop();
  }
  return { ...table, rows };
}
