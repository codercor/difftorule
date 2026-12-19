import { describe, expect, it } from "vitest";
import {
  alignTables, normalizeNetSuiteSavedSearch, parseCsvTable, validateSelectionContract,
} from "../src/index.js";

const options = {
  cycleId: "search-1", epistemicTag: "illustrative", currencyColumns: ["Amount"],
} as const;

describe("NetSuite saved-search CSV", () => {
  it("drops trailing totals and removes grouping commas without rounding amounts or changing keys", () => {
    const table = normalizeNetSuiteSavedSearch({
      ...options,
      csvText: [
        "\uFEFFID,Memo,Amount",
        '0001,"A, B","1,200.00"',
        '0002,"1,200.00","9,007,199,254,740,993.1200"',
        'Total,,"9,007,199,254,742,193.1200"',
      ].join("\r\n"),
    });
    expect(table).toEqual(parseCsvTable({
      ...options,
      csvText: 'ID,Memo,Amount\n0001,"A, B",1200.00\n0002,"1,200.00",9007199254740993.1200',
    }));
  });

  it("keeps signs, currency symbols, accounting parentheses and trailing zeros in selected columns", () => {
    const table = normalizeNetSuiteSavedSearch({
      ...options,
      currencyColumns: ["Amount", "Tax"],
      csvText: [
        "ID,Amount,Tax",
        '0007,"-$1,234.50","(2,000.0000)"',
        '0008,"+1,000,000.01",',
        'Subtotal,"$1,500.00",',
        ' GRAND TOTAL: ,"$1,500.00","(2,000.0000)"',
      ].join("\n"),
    });
    expect(table.rows.map(row => row.cells)).toEqual([
      { ID: "0007", Amount: "-$1234.50", Tax: "(2000.0000)" },
      { ID: "0008", Amount: "+1000000.01", Tax: "" },
    ]);
  });

  it("leaves malformed groupings, decimal commas and non-amount text alone", () => {
    const csvText = 'ID,Amount\n1,"12,34.50"\n2,"1.234,00"\n3,"approx. 1,000.00"';
    expect(normalizeNetSuiteSavedSearch({ ...options, csvText })).toEqual(parseCsvTable({ ...options, csvText }));
  });

  it("keeps interior totals, similar names, and a final record with a populated key", () => {
    const csvText = "ID,Name,Amount\n,Total,1.00\n,Total Supply,2.00\n0003,Total,3.00";
    expect(normalizeNetSuiteSavedSearch({ ...options, csvText })).toEqual(parseCsvTable({ ...options, csvText }));
  });

  it("keeps a trailing Total key when there is no numeric summary", () => {
    for (const value of ["", "pending"]) {
      const csvText = `ID,Amount\n0001,1.00\nTotal,${value}`;
      const table = normalizeNetSuiteSavedSearch({ ...options, csvText });
      expect(table.rows[1]?.cells).toEqual({ ID: "Total", Amount: value });
    }
  });

  it("validates row widths before dropping footers, including unquoted thousands separators", () => {
    const read = (row: string) => normalizeNetSuiteSavedSearch({ ...options, csvText: `ID,Amount\n001,1.00\n${row}` });
    expect(() => read("002")).toThrow(/CSV row 2 has 1 columns; expected 2/);
    expect(() => read("002,1,200.00")).toThrow(/CSV row 2 has 3 columns; expected 2/);
    expect(() => read("Total,1.00,")).toThrow(/CSV row 2 has 3 columns; expected 2/);
  });

  it("rejects empty, duplicate and unknown currency selections", () => {
    const read = (currencyColumns: string[]) =>
      normalizeNetSuiteSavedSearch({ ...options, csvText: "ID,Amount\n001,2.00", currencyColumns });
    expect(() => read([])).toThrow(/at least one currency column/);
    expect(() => read(["Amount", " Amount "])).toThrow(/Duplicate currency column/);
    expect(() => read(["Missing"])).toThrow(/Unknown currency column/);
  });

  it("preserves duplicate and missing keys for quarantine after stripping the footer", () => {
    const table = normalizeNetSuiteSavedSearch({
      ...options, csvText: "ID,Amount\n001,1.00\n001,2.00\n,3.00\nTotal,6.00",
    });
    const { keys } = validateSelectionContract({ table, keyColumns: ["ID"] });
    const aligned = alignTables({ rawTable: table, finalTable: table, keyColumns: keys });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.quarantined.map(event => event.kind).sort()).toEqual(["duplicate_key", "missing_key", "missing_key"]);
  });
});
