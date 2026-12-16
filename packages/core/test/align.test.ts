import { describe, expect, it } from "vitest";
import { FIXTURE_PACKS } from "difftorule-fixtures";
import { alignTables } from "../src/align.js";
import { diffAlignedPairs } from "../src/diff.js";
import {
  parseCsvTable,
  parseNotesCsv,
  tableFromRows,
  validateSelectionContract,
} from "../src/ingest.js";
import { INPUT_LIMITS, parseColumnName } from "../src/types.js";

const col = parseColumnName;

describe("ingest & strict alignment adversarial suite", () => {
  it("1. preserves leading-zero string keys without numeric coercion in parseCsvTable", () => {
    const raw = parseCsvTable({
      csvText: "po_line_id,amount\n00001001,100.00\n1001,200.00\n",
      cycleId: "c1",
      epistemicTag: "observed",
    });
    const final = parseCsvTable({
      csvText: "po_line_id,amount\n00001001,150.00\n1001,200.00\n",
      cycleId: "c1",
      epistemicTag: "observed",
    });

    expect(raw.rows[0]?.cells["po_line_id"]).toBe("00001001");
    expect(raw.rows[1]?.cells["po_line_id"]).toBe("1001");

    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("po_line_id")],
    });
    expect(aligned.quarantined).toHaveLength(0);
    expect(aligned.matched).toHaveLength(2);

    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("amount")] });
    expect(diffs[0]).toMatchObject({
      beforeValue: "100.00",
      afterValue: "150.00",
      changed: true,
    });
    expect(diffs[1]).toMatchObject({
      beforeValue: "200.00",
      afterValue: "200.00",
      changed: false,
    });
  });

  it("2. never coerces 00001001 to match 1001 across raw and final", () => {
    const raw = parseCsvTable({
      csvText: "id,val\n00001001,A\n",
      cycleId: "c1",
      epistemicTag: "observed",
    });
    const final = parseCsvTable({
      csvText: "id,val\n1001,B\n",
      cycleId: "c1",
      epistemicTag: "observed",
    });

    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("id")],
    });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.structuralChanges).toHaveLength(2);
    expect(aligned.structuralChanges.map((e) => e.kind).sort()).toEqual(["added", "deleted"]);
    expect(diffAlignedPairs({ aligned, targetColumns: [col("val")] })).toHaveLength(0);
  });

  it("3. preserves leading-zero business keys and validates schema in parseNotesCsv", () => {
    const notes = parseNotesCsv(
      "\uFEFFevidence_id,business_key,timestamp,source,text\r\nEV-1,00001023,2026-03-13T09:15:00Z,email,\"Shipped 00001023\"\r\n",
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.businessKey).toBe("00001023");
    expect(notes[0]?.evidenceId).toBe("EV-1");
  });

  it("4. strips UTF-8 BOM from parseCsvTable headers cleanly", () => {
    const table = parseCsvTable({
      csvText: "\uFEFFinvoice_id,cost_center\n00904101,CC-EMEA-01\n",
      cycleId: "c-bom",
      epistemicTag: "observed",
    });
    expect(table.columns).toEqual([col("invoice_id"), col("cost_center")]);
    expect(table.rows[0]?.cells["invoice_id"]).toBe("00904101");
  });

  it("reads semicolon CSV with a BOM, decimal commas, and quoted semicolons", () => {
    const table = parseCsvTable({
      csvText: '\uFEFFsku;price;description\r\n00001;1,25;"Café; dark"\r\n00002;4,00;Tea\r\n',
      cycleId: "c-semicolon",
      epistemicTag: "illustrative",
    });
    expect(table.columns).toEqual(["sku", "price", "description"]);
    expect(table.rows.map((row) => row.cells)).toEqual([
      { sku: "00001", price: "1,25", description: "Café; dark" },
      { sku: "00002", price: "4,00", description: "Tea" },
    ]);
  });

  it("rejects a short semicolon CSV with a missing cell", () => {
    expect(() => parseCsvTable({
      csvText: "\uFEFFsku;description\r\n00001;Tea\r\n00002\r\n",
      cycleId: "c-semicolon",
      epistemicTag: "illustrative",
    })).toThrow("CSV row 2 has 1 columns; expected 2");
  });

  it("preserves semicolons inside quoted single-column CSV cells", () => {
    const table = parseCsvTable({
      csvText: '\uFEFF"description;short"\r\n"Tea; hot"\r\n',
      cycleId: "c-one-column",
      epistemicTag: "illustrative",
    });
    expect(table.columns).toEqual(["description;short"]);
    expect(table.rows[0]?.cells).toEqual({ "description;short": "Tea; hot" });
  });

  it("5. handles CRLF, trailing greedy blank lines, quoted commas, escaped quotes, and embedded newlines", () => {
    const csv =
      'id,note,status\r\n"001","Line 1, ""quoted""\nLine 2",OK\r\n\r\n   \r\n"002",Plain,HOLD\r\n\r\n';
    const table = parseCsvTable({
      csvText: csv,
      cycleId: "c-quoted",
      epistemicTag: "observed",
    });
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]?.cells["note"]).toBe('Line 1, "quoted"\nLine 2');
    expect(table.rows[1]?.cells["id"]).toBe("002");
  });

  it("6. preserves intentional leading/trailing whitespace in data cells", () => {
    const raw = parseCsvTable({
      csvText: "id,code\n001, sup-alpha \n",
      cycleId: "c-ws",
      epistemicTag: "observed",
    });
    const final = parseCsvTable({
      csvText: "id,code\n001,SUP-ALPHA\n",
      cycleId: "c-ws",
      epistemicTag: "observed",
    });
    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("id")],
    });
    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("code")] });
    expect(diffs[0]).toMatchObject({
      beforeValue: " sup-alpha ",
      afterValue: "SUP-ALPHA",
      changed: true,
    });
  });

  it("7. rejects non-rectangular CSV rows loudly", () => {
    expect(() =>
      parseCsvTable({
        csvText: "id,a,b\n1,x\n",
        cycleId: "c-rect",
        epistemicTag: "observed",
      }),
    ).toThrow(/expected 3/i);
  });

  it("8. rejects duplicate or empty column headers loudly", () => {
    expect(() =>
      parseCsvTable({
        csvText: "id,id\n1,2\n",
        cycleId: "c-dup-hdr",
        epistemicTag: "observed",
      }),
    ).toThrow(/Duplicate column header/i);

    expect(() =>
      parseCsvTable({
        csvText: "id,  \n1,2\n",
        cycleId: "c-empty-hdr",
        epistemicTag: "observed",
      }),
    ).toThrow(/Invalid column name/i);
  });

  it("9. rejects malformed CSV quote syntax loudly", () => {
    expect(() =>
      parseCsvTable({
        csvText: 'id,val\n1,"unclosed\n',
        cycleId: "c-bad-quote",
        epistemicTag: "observed",
      }),
    ).toThrow(/CSV parse error/i);
  });

  it("10. enforces INPUT_LIMITS for MAX_ROWS and MAX_COLUMNS", () => {
    const tooManyCols = Array.from({ length: INPUT_LIMITS.MAX_COLUMNS + 1 }, (_, i) => `c${i}`);
    expect(() =>
      tableFromRows({
        cycleId: "c-limit",
        columns: tooManyCols,
        rows: [],
        epistemicTag: "observed",
      }),
    ).toThrow(/exceeds limit/i);

    const tooManyRows = Array.from({ length: INPUT_LIMITS.MAX_ROWS + 1 }, (_, i) => ({
      id: String(i),
    }));
    expect(() =>
      tableFromRows({
        cycleId: "c-limit",
        columns: ["id"],
        rows: tooManyRows,
        epistemicTag: "observed",
      }),
    ).toThrow(/exceeds limit/i);
  });

  it("11. enforces validateSelectionContract limits, missing columns, key/target conflict, and allows predictor+target overlap", () => {
    const table = tableFromRows({
      cycleId: "c-sel",
      columns: ["id", "supplier_code", "delay_days", "escalation"],
      rows: [{ id: "1", supplier_code: "a", delay_days: "0", escalation: "NONE" }],
      epistemicTag: "observed",
    });

    const valid = validateSelectionContract({
      table,
      keyColumns: ["id"],
      predictorColumns: ["supplier_code", "delay_days"],
      targetColumns: ["supplier_code", "delay_days", "escalation"],
    });
    expect(valid.keys).toEqual([col("id")]);
    expect(valid.targets).toHaveLength(3);

    expect(() =>
      validateSelectionContract({ table, keyColumns: [], targetColumns: ["escalation"] }),
    ).toThrow(/At least one key column/i);

    expect(() =>
      validateSelectionContract({ table, keyColumns: ["id"], targetColumns: ["id"] }),
    ).toThrow(/cannot also be a target column/i);

    expect(() =>
      validateSelectionContract({ table, keyColumns: ["missing_col"] }),
    ).toThrow(/does not exist/i);
  });

  it("12. quarantines entire group when duplicate key appears on raw side (2 raw vs 1 final)", () => {
    const raw = tableFromRows({
      cycleId: "c-dup-raw",
      columns: ["id", "val"],
      rows: [
        { id: "K1", val: "10" },
        { id: "K1", val: "20" },
        { id: "K2", val: "30" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-dup-raw",
      columns: ["id", "val"],
      rows: [
        { id: "K1", val: "99" },
        { id: "K2", val: "35" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched.map((m) => m.key)).toEqual(["K2"]);
    expect(aligned.quarantined).toHaveLength(1);
    expect(aligned.quarantined[0]).toMatchObject({
      kind: "duplicate_key",
      key: "K1",
    });
    if (aligned.quarantined[0]?.kind === "duplicate_key") {
      expect(aligned.quarantined[0].rawRows).toHaveLength(2);
      expect(aligned.quarantined[0].finalRows).toHaveLength(1);
    }

    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("val")] });
    expect(diffs.map((d) => d.key)).toEqual(["K2"]);
  });

  it("13. quarantines entire group when duplicate key appears on final side (1 raw vs 2 final)", () => {
    const raw = tableFromRows({
      cycleId: "c-dup-final",
      columns: ["id", "val"],
      rows: [{ id: "K1", val: "10" }],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-dup-final",
      columns: ["id", "val"],
      rows: [
        { id: "K1", val: "11" },
        { id: "K1", val: "12" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.quarantined).toHaveLength(1);
    expect(aligned.quarantined[0]?.kind).toBe("duplicate_key");
  });

  it("14. never uses positional fallback when duplicate keys appear in identical count (2 raw vs 2 final)", () => {
    const raw = tableFromRows({
      cycleId: "c-no-pos",
      columns: ["id", "val"],
      rows: [
        { id: "DUP", val: "A" },
        { id: "DUP", val: "B" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-no-pos",
      columns: ["id", "val"],
      rows: [
        { id: "DUP", val: "A2" },
        { id: "DUP", val: "B2" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.quarantined).toHaveLength(1);
    expect(aligned.quarantined[0]?.kind).toBe("duplicate_key");
    if (aligned.quarantined[0]?.kind === "duplicate_key") {
      expect(aligned.quarantined[0].rawRows).toHaveLength(2);
      expect(aligned.quarantined[0].finalRows).toHaveLength(2);
    }
  });

  it("15. quarantines one-sided duplicates as duplicate_key instead of structural added/deleted", () => {
    const raw = tableFromRows({
      cycleId: "c-one-side-dup",
      columns: ["id", "val"],
      rows: [
        { id: "DUP_RAW", val: "1" },
        { id: "DUP_RAW", val: "2" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-one-side-dup",
      columns: ["id", "val"],
      rows: [
        { id: "DUP_FINAL", val: "3" },
        { id: "DUP_FINAL", val: "4" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.structuralChanges).toHaveLength(0);
    expect(aligned.quarantined).toHaveLength(2);
    expect(aligned.quarantined.every((q) => q.kind === "duplicate_key")).toBe(true);
  });

  it("16. quarantines empty and whitespace-only key cells as missing_key with exact side and rowIndex", () => {
    const raw = tableFromRows({
      cycleId: "c-missing",
      columns: ["id", "val"],
      rows: [
        { id: "", val: "a" },
        { id: "K1", val: "b" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-missing",
      columns: ["id", "val"],
      rows: [
        { id: "K1", val: "b2" },
        { id: "   ", val: "c" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched.map((m) => m.key)).toEqual(["K1"]);
    expect(aligned.quarantined).toHaveLength(2);
    expect(aligned.quarantined[0]).toMatchObject({
      kind: "missing_key",
      side: "raw",
      rowIndex: 0,
    });
    expect(aligned.quarantined[1]).toMatchObject({
      kind: "missing_key",
      side: "final",
      rowIndex: 1,
    });
  });

  it("17. quarantines row if ANY part of a multi-column composite key is missing", () => {
    const raw = tableFromRows({
      cycleId: "c-comp-missing",
      columns: ["org", "line_id", "amount"],
      rows: [
        { org: "US01", line_id: "", amount: "10" },
        { org: "US01", line_id: "001", amount: "20" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-comp-missing",
      columns: ["org", "line_id", "amount"],
      rows: [{ org: "US01", line_id: "001", amount: "25" }],
      epistemicTag: "observed",
    });

    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("org"), col("line_id")],
    });
    expect(aligned.matched).toHaveLength(1);
    expect(aligned.quarantined).toHaveLength(1);
    expect(aligned.quarantined[0]).toMatchObject({
      kind: "missing_key",
      side: "raw",
      rowIndex: 0,
    });
  });

  it("18. prevents composite key boundary collisions when key cells contain pipe delimiters", () => {
    const raw = tableFromRows({
      cycleId: "c-pipe",
      columns: ["part1", "part2", "val"],
      rows: [
        { part1: "a|b", part2: "c", val: "v1" },
        { part1: "a", part2: "b|c", val: "v2" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-pipe",
      columns: ["part1", "part2", "val"],
      rows: [
        { part1: "a", part2: "b|c", val: "v2-updated" },
        { part1: "a|b", part2: "c", val: "v1-updated" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("part1"), col("part2")],
    });
    expect(aligned.quarantined).toHaveLength(0);
    expect(aligned.matched).toHaveLength(2);
    expect(aligned.reorderedCount).toBe(2);

    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("val")] });
    expect(diffs[0]).toMatchObject({ beforeValue: "v1", afterValue: "v1-updated", changed: true });
    expect(diffs[1]).toMatchObject({ beforeValue: "v2", afterValue: "v2-updated", changed: true });
  });

  it("19. aligns reordered rows strictly by key and reports accurate reorderedCount", () => {
    const raw = tableFromRows({
      cycleId: "c-reorder",
      columns: ["id", "val"],
      rows: [
        { id: "R1", val: "one" },
        { id: "R2", val: "two" },
        { id: "R3", val: "three" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-reorder",
      columns: ["id", "val"],
      rows: [
        { id: "R3", val: "THREE" },
        { id: "R1", val: "ONE" },
        { id: "R2", val: "TWO" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.reorderedCount).toBe(3);
    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("val")] });
    expect(diffs.every((d) => d.beforeValue.toUpperCase() === d.afterValue)).toBe(true);
  });

  it("20. keeps reorderedCount at 0 when rows are only added or deleted without relative reordering", () => {
    const raw = tableFromRows({
      cycleId: "c-struct",
      columns: ["id", "val"],
      rows: [
        { id: "A", val: "1" },
        { id: "DEL", val: "2" },
        { id: "B", val: "3" },
      ],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-struct",
      columns: ["id", "val"],
      rows: [
        { id: "ADD_TOP", val: "0" },
        { id: "A", val: "1" },
        { id: "B", val: "30" },
      ],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched.map((m) => m.key)).toEqual(["A", "B"]);
    expect(aligned.reorderedCount).toBe(0);
    expect(aligned.structuralChanges).toHaveLength(2);
  });

  it("21. rejects fuzzy key matching across case or whitespace differences", () => {
    const raw = tableFromRows({
      cycleId: "c-fuzzy",
      columns: ["id", "val"],
      rows: [{ id: "abc", val: "1" }],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-fuzzy",
      columns: ["id", "val"],
      rows: [{ id: "ABC", val: "2" }],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    expect(aligned.matched).toHaveLength(0);
    expect(aligned.structuralChanges.map((s) => s.kind).sort()).toEqual(["added", "deleted"]);
  });

  it("22. handles new target column added only in final table (BPI-2019 pattern)", () => {
    const pack = FIXTURE_PACKS.bpi2019;
    const train0 = pack.trainCycles[0];
    if (!train0) throw new Error("Missing bpi2019 train cycle");

    const raw = parseCsvTable({
      csvText: train0.rawCsv,
      cycleId: train0.cycleId,
      epistemicTag: "observed",
    });
    const final = parseCsvTable({
      csvText: train0.finalCsv,
      cycleId: train0.cycleId,
      epistemicTag: "illustrative",
    });

    const aligned = alignTables({
      rawTable: raw,
      finalTable: final,
      keyColumns: [col("date")],
    });
    expect(aligned.matched).toHaveLength(31);
    expect(aligned.quarantined).toHaveLength(0);

    const diffs = diffAlignedPairs({
      aligned,
      targetColumns: [col("high_volume_flag")],
    });
    expect(diffs).toHaveLength(31);
    expect(diffs.every((d) => d.beforeValue === "" && d.changed)).toBe(true);
    expect(diffs[0]?.afterValue).toBe("NORMAL");
    expect(diffs[2]?.afterValue).toBe("FLAG");
  });

  it("23. quarantines duplicate 00001099 in supplier-rescheduling March fixture and parses notes", () => {
    const pack = FIXTURE_PACKS["supplier-rescheduling"];
    const marRaw = parseCsvTable({
      csvText: pack.nextCycle.rawCsv,
      cycleId: pack.nextCycle.cycleId,
      epistemicTag: "observed",
    });
    const notes = parseNotesCsv(pack.nextCycle.notesCsv ?? "");
    expect(notes).toHaveLength(5);
    expect(notes.every((n) => n.businessKey.startsWith("0000"))).toBe(true);

    // Self-aligning marRaw reveals duplicate 00001099 quarantined as duplicate_key
    const aligned = alignTables({
      rawTable: marRaw,
      finalTable: marRaw,
      keyColumns: [col("po_line_id")],
    });
    expect(aligned.matched).toHaveLength(6);
    expect(aligned.quarantined).toHaveLength(1);
    expect(aligned.quarantined[0]).toMatchObject({
      kind: "duplicate_key",
      key: "00001099",
    });
  });

  it("24. detects exact numeric formatting string differences (1000.00 vs 1000) in diffAlignedPairs", () => {
    const raw = tableFromRows({
      cycleId: "c-fmt",
      columns: ["id", "gross_amount"],
      rows: [{ id: "00904101", gross_amount: "1000.00" }],
      epistemicTag: "observed",
    });
    const final = tableFromRows({
      cycleId: "c-fmt",
      columns: ["id", "gross_amount"],
      rows: [{ id: "00904101", gross_amount: "1000" }],
      epistemicTag: "observed",
    });

    const aligned = alignTables({ rawTable: raw, finalTable: final, keyColumns: [col("id")] });
    const diffs = diffAlignedPairs({ aligned, targetColumns: [col("gross_amount")] });
    expect(diffs[0]?.changed).toBe(true);
    expect(diffs[0]?.beforeValue).toBe("1000.00");
    expect(diffs[0]?.afterValue).toBe("1000");
  });
});
