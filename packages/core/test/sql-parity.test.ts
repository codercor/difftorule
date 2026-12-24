import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { FIXTURE_PACKS } from "difftorule-fixtures";
import { parseCsvTable } from "../src/ingest.js";
import { evaluateExpr } from "../src/ir.js";
import { exportRestrictedSql } from "../src/sql-export.js";
import {
  parseColumnName,
  parseRecipeId,
  type ApprovedColumnPolicy,
  type ColumnName,
  type ExprIR,
  type FrozenRecipe,
  type TableData,
} from "../src/types.js";

const col = parseColumnName;

function adaptDatesForSqlite(sql: string): string {
  // Rewrite ANSI/Postgres date subtraction & addition emitted by sql-export into SQLite equivalents
  // while leaving all CASE, TRIM, UPPER, LOWER, SUBSTR, CAST(NUMERIC/DOUBLE), CTEs intact.
  const dateDiffPattern =
    /\(CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\) - CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\)\)/g;
  const withDiff = sql.replace(
    dateDiffPattern,
    "CAST((julianday($1) - julianday($2)) AS INTEGER)",
  );

  const dateOffsetPattern =
    /CAST\(\(CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\) ([+-]) (\d+)\) AS DATE\)/g;
  const withOffset = withDiff.replace(
    dateOffsetPattern,
    (_m, colIdent: string, sign: string, days: string) =>
      `date(${colIdent}, '${sign}${days} days')`,
  );
  // Snowflake uses a different date-function spelling. Translate those exact
  // expressions for the same credential-free SQLite parity harness.
  const snowflakeDiffPattern =
    /DATEDIFF\('day', CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\), CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\)\)/g;
  const snowflakeOffsetPattern =
    /DATEADD\('day', (-?\d+), CAST\(NULLIF\(TRIM\(CAST\(("[^"]+") AS VARCHAR\)\), ''\) AS DATE\)\)/g;
  return withOffset
    .replace(snowflakeDiffPattern, "CAST((julianday($2) - julianday($1)) AS INTEGER)")
    .replace(snowflakeOffsetPattern, (_m, days: string, column: string) =>
      `date(${column}, '${days} days')`,
    );
}

function executeModelSqlOnTable(
  modelSql: string,
  table: TableData,
  tableName = "raw_input",
): Readonly<Record<string, unknown>>[] {
  const db = new DatabaseSync(":memory:");
  try {
    const colDefs = table.columns.map((c) => `"${c.replace(/"/g, '""')}" TEXT`).join(", ");
    db.exec(`CREATE TABLE ${tableName} (${colDefs});`);

    const placeholders = table.columns.map(() => "?").join(", ");
    const colList = table.columns.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
    const insertStmt = db.prepare(`INSERT INTO ${tableName} (${colList}) VALUES (${placeholders});`);

    for (const row of table.rows) {
      const values = table.columns.map((c) => row.cells[c] ?? "");
      insertStmt.run(...values);
    }

    const sqliteSql = adaptDatesForSqlite(modelSql);
    const selectStmt = db.prepare(sqliteSql);
    const rows = selectStmt.all();
    return rows.map((r) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        out[k] = v;
      }
      return out;
    });
  } finally {
    db.close();
  }
}

function evaluateRecipeSequential(
  recipe: FrozenRecipe,
  table: TableData,
): Readonly<Record<string, string>>[] {
  const sorted = [...recipe.columnPolicies].sort((a, b) => a.dependencyOrder - b.dependencyOrder);
  return table.rows.map((row) => {
    const resolved: Record<string, string> = {};
    for (const policy of sorted) {
      const outcome = evaluateExpr(policy.expr, { row, resolvedColumns: resolved });
      if (outcome.kind !== "value") {
        throw new Error(
          `Expected deterministic value for ${policy.targetColumn} at row ${row.rowIndex}, got abstain: ${outcome.reason}`,
        );
      }
      resolved[policy.targetColumn] = outcome.value;
    }
    return resolved;
  });
}

function makePolicy(
  target: string,
  expr: ExprIR,
  options?: {
    dependencyOrder?: number;
    dependsOn?: readonly string[];
    preferredLane?: ApprovedColumnPolicy["preferredLane"];
    family?: ApprovedColumnPolicy["family"];
  },
): ApprovedColumnPolicy {
  return {
    targetColumn: col(target),
    dependencyOrder: options?.dependencyOrder ?? 0,
    dependsOn: (options?.dependsOn ?? []).map(col),
    expr,
    readableFormula: target,
    family: options?.family ?? "conditional",
    preferredLane: options?.preferredLane ?? "lane1_deterministic",
    humanApprovedAutoApply: true,
    datedExceptions: [],
  };
}

describe.each(["ansi", "snowflake"] as const)("restricted SQL export (%s) & evaluateExpr parity", (dialect) => {
  it("achieves 100% SQL execution parity on BPI-2019 golden rows", () => {
    const pack = FIXTURE_PACKS.bpi2019;
    const janRaw = parseCsvTable({
      csvText: pack.trainCycles[0]?.rawCsv ?? "",
      cycleId: "2018-01",
      epistemicTag: "observed",
    });
    const janFinal = parseCsvTable({
      csvText: pack.trainCycles[0]?.finalCsv ?? "",
      cycleId: "2018-01",
      epistemicTag: "illustrative",
    });

    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("bpi2019-v1"),
      createdAt: "2026-01-01T00:00:00Z",
      keyColumns: [col("date")],
      predictorColumns: pack.predictorColumns.map(col),
      columnPolicies: [
        makePolicy("high_volume_flag", {
          kind: "conditional",
          predicate: {
            kind: "compare_num",
            column: col("po_lines_created"),
            op: ">=",
            threshold: 10,
          },
          thenExpr: { kind: "literal", value: "FLAG" },
          elseExpr: { kind: "literal", value: "NORMAL" },
        }),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect, sourceTableName: "bpi_raw" });
    expect(exported.entries).toHaveLength(1);
    expect(exported.entries[0]?.supported).toBe(true);
    expect(exported.modelSql).toContain("CASE WHEN");

    const sqlRows = executeModelSqlOnTable(exported.modelSql, janRaw, "bpi_raw");
    const evalRows = evaluateRecipeSequential(recipe, janRaw);

    expect(sqlRows).toHaveLength(janRaw.rows.length);
    for (let i = 0; i < janRaw.rows.length; i += 1) {
      const expected = janFinal.rows[i]?.cells["high_volume_flag"];
      expect(evalRows[i]?.["high_volume_flag"]).toBe(expected);
      expect(String(sqlRows[i]?.["high_volume_flag"])).toBe(evalRows[i]?.["high_volume_flag"]);
    }
  });

  it("chains CTEs cleanly for supplier-rescheduling (text_normalize + date_diff_days -> tiered_conditional) with full parity", () => {
    const pack = FIXTURE_PACKS["supplier-rescheduling"];
    const janRaw = parseCsvTable({
      csvText: pack.trainCycles[0]?.rawCsv ?? "",
      cycleId: "2026-01",
      epistemicTag: "observed",
    });
    const janFinal = parseCsvTable({
      csvText: pack.trainCycles[0]?.finalCsv ?? "",
      cycleId: "2026-01",
      epistemicTag: "illustrative",
    });

    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("supplier-v1"),
      createdAt: "2026-02-01T00:00:00Z",
      keyColumns: [col("po_line_id")],
      predictorColumns: pack.predictorColumns.map(col),
      columnPolicies: [
        makePolicy(
          "supplier_code",
          {
            kind: "text_normalize",
            sourceColumn: col("supplier_code"),
            trim: true,
            casing: "upper",
          },
          { dependencyOrder: 0, family: "text" },
        ),
        makePolicy(
          "delay_days",
          {
            kind: "date_diff_days",
            endColumn: col("delivery_date"),
            startColumn: col("requested_date"),
          },
          { dependencyOrder: 0, family: "date" },
        ),
        makePolicy(
          "escalation_level",
          {
            kind: "tiered_conditional",
            branches: [
              {
                predicate: { kind: "compare_num", column: col("delay_days"), op: ">=", threshold: 5 },
                expr: { kind: "literal", value: "ESCALATE" },
              },
              {
                predicate: { kind: "compare_num", column: col("delay_days"), op: ">=", threshold: 3 },
                expr: { kind: "literal", value: "WATCH" },
              },
            ],
            elseExpr: { kind: "literal", value: "NONE" },
          },
          { dependencyOrder: 1, dependsOn: ["delay_days"], family: "tiered" },
        ),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect });
    expect(exported.entries.every((e) => e.supported)).toBe(true);
    expect(exported.modelSql).toContain("WITH stage_0 AS");
    expect(exported.modelSql).toContain("stage_1 AS");
    const delaySql = exported.entries.find((entry) => entry.targetColumn === col("delay_days"))?.sqlExpression;
    if (dialect === "snowflake") {
      expect(delaySql).toContain("DATEDIFF('day',");
    } else {
      expect(delaySql).toContain(" AS DATE) - CAST(");
    }
    expect(exported.modelSql).toContain("UPPER(TRIM(");

    const sqlRows = executeModelSqlOnTable(exported.modelSql, janRaw);
    const evalRows = evaluateRecipeSequential(recipe, janRaw);

    for (let i = 0; i < janRaw.rows.length; i += 1) {
      const finalRow = janFinal.rows[i];
      expect(String(sqlRows[i]?.["supplier_code"])).toBe(evalRows[i]?.["supplier_code"]);
      expect(String(sqlRows[i]?.["supplier_code"])).toBe(finalRow?.cells["supplier_code"]);

      expect(String(sqlRows[i]?.["delay_days"])).toBe(evalRows[i]?.["delay_days"]);
      expect(String(sqlRows[i]?.["delay_days"])).toBe(finalRow?.cells["delay_days"]);

      expect(String(sqlRows[i]?.["escalation_level"])).toBe(evalRows[i]?.["escalation_level"]);
      expect(String(sqlRows[i]?.["escalation_level"])).toBe(finalRow?.cells["escalation_level"]);
    }
  });

  it("achieves parity on finance-reconciliation golden rows", () => {
    const pack = FIXTURE_PACKS["finance-reconciliation"];
    const febRaw = parseCsvTable({
      csvText: pack.trainCycles[1]?.rawCsv ?? "",
      cycleId: "2026-02",
      epistemicTag: "observed",
    });
    const febFinal = parseCsvTable({
      csvText: pack.trainCycles[1]?.finalCsv ?? "",
      cycleId: "2026-02",
      epistemicTag: "illustrative",
    });

    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("finance-v1"),
      createdAt: "2026-02-01T00:00:00Z",
      keyColumns: [col("invoice_id")],
      predictorColumns: pack.predictorColumns.map(col),
      columnPolicies: [
        makePolicy(
          "cost_center",
          {
            kind: "text_normalize",
            sourceColumn: col("cost_center"),
            trim: true,
            casing: "upper",
          },
          { family: "text" },
        ),
        makePolicy("audit_status", {
          kind: "conditional",
          predicate: { kind: "compare_num", column: col("gross_amount"), op: ">=", threshold: 5000 },
          thenExpr: { kind: "literal", value: "FINANCE_REVIEW" },
          elseExpr: { kind: "literal", value: "AUTO_CLEAR" },
        }),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect });
    expect(exported.entries.every((e) => e.supported)).toBe(true);

    const sqlRows = executeModelSqlOnTable(exported.modelSql, febRaw);
    const evalRows = evaluateRecipeSequential(recipe, febRaw);

    for (let i = 0; i < febRaw.rows.length; i += 1) {
      expect(String(sqlRows[i]?.["cost_center"])).toBe(evalRows[i]?.["cost_center"]);
      expect(String(sqlRows[i]?.["cost_center"])).toBe(febFinal.rows[i]?.cells["cost_center"]);
      expect(String(sqlRows[i]?.["audit_status"])).toBe(evalRows[i]?.["audit_status"]);
      expect(String(sqlRows[i]?.["audit_status"])).toBe(febFinal.rows[i]?.cells["audit_status"]);
    }
  });

  it("matches evaluateExpr across all Lane 1 ExprIR and PredicateIR variants including prefix/suffix, mapping, arithmetic, date_offset, dependency_ref, and special chars", () => {
    const table = parseCsvTable({
      csvText: [
        "id,tag,code,qty,rate,start_date,note",
        "1,  pre-Alpha-suf ,A,10,2.5,2026-01-10,O'Reilly",
        "2,PRE-beta-SUF,B,25,1.2,2026-02-01,",
        "3,gamma,C,0,4.0,2026-03-05,   ",
      ].join("\n"),
      cycleId: "c-all",
      epistemicTag: "observed",
    });

    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("comprehensive-v1"),
      createdAt: "2026-03-01T00:00:00Z",
      keyColumns: [col("id")],
      predictorColumns: ["tag", "code", "qty", "rate", "start_date", "note"].map(col),
      columnPolicies: [
        makePolicy(
          "norm_tag",
          {
            kind: "text_normalize",
            sourceColumn: col("tag"),
            trim: true,
            casing: "lower",
            stripPrefix: "pre-",
            stripSuffix: "-suf",
          },
          { dependencyOrder: 0, family: "text" },
        ),
        makePolicy(
          "mapped_code",
          {
            kind: "mapping",
            sourceColumn: col("code"),
            entries: { A: "ALPHA", B: "BETA" },
            onUnmapped: "copy",
          },
          { dependencyOrder: 0, family: "mapping" },
        ),
        makePolicy(
          "line_total",
          {
            kind: "numeric_op",
            leftColumn: col("qty"),
            op: "mul",
            operand: { kind: "column", column: col("rate") },
            precision: 2,
          },
          { dependencyOrder: 0, family: "numeric" },
        ),
        makePolicy(
          "due_date",
          {
            kind: "date_offset",
            sourceColumn: col("start_date"),
            offsetDays: 7,
          },
          { dependencyOrder: 0, family: "date" },
        ),
        makePolicy(
          "adjusted_date",
          {
            kind: "conditional",
            predicate: { kind: "compare_num", column: col("qty"), op: ">", threshold: 10 },
            thenExpr: { kind: "date_offset", sourceColumn: col("start_date"), offsetDays: -3 },
            elseExpr: { kind: "date_offset", sourceColumn: col("start_date"), offsetDays: 2 },
          },
          { dependencyOrder: 0, family: "conditional" },
        ),
        makePolicy(
          "note_copy",
          {
            kind: "identity",
            sourceColumn: col("note"),
          },
          { dependencyOrder: 0, family: "identity" },
        ),
        makePolicy(
          "note_status",
          {
            kind: "conditional",
            predicate: {
              kind: "or",
              left: { kind: "is_null", column: col("note"), negated: false },
              right: {
                kind: "and",
                left: { kind: "compare_str", column: col("mapped_code"), op: "=", value: "ALPHA" },
                right: { kind: "compare_num", column: col("line_total"), op: ">=", threshold: 25 },
              },
            },
            thenExpr: { kind: "dependency_ref", targetColumn: col("norm_tag") },
            elseExpr: { kind: "literal", value: "OK'D" },
          },
          {
            dependencyOrder: 1,
            dependsOn: ["mapped_code", "line_total", "norm_tag"],
          },
        ),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect });
    expect(exported.entries.every((e) => e.supported)).toBe(true);
    const dueDateSql = exported.entries.find((entry) => entry.targetColumn === col("due_date"))?.sqlExpression;
    const adjustedDateSql = exported.entries.find((entry) => entry.targetColumn === col("adjusted_date"))?.sqlExpression;
    if (dialect === "snowflake") {
      expect(dueDateSql).toContain("DATEADD('day', 7,");
      expect(adjustedDateSql).toContain("DATEADD('day', -3,");
      expect(adjustedDateSql).toContain("DATEADD('day', 2,");
    } else {
      expect(dueDateSql).toContain(" AS DATE) + 7");
    }

    const sqlRows = executeModelSqlOnTable(exported.modelSql, table);
    const evalRows = evaluateRecipeSequential(recipe, table);

    for (let i = 0; i < table.rows.length; i += 1) {
      expect(String(sqlRows[i]?.["norm_tag"])).toBe(evalRows[i]?.["norm_tag"]);
      expect(String(sqlRows[i]?.["mapped_code"])).toBe(evalRows[i]?.["mapped_code"]);
      expect(Number(sqlRows[i]?.["line_total"])).toBeCloseTo(
        Number(evalRows[i]?.["line_total"]),
        6,
      );
      expect(String(sqlRows[i]?.["due_date"])).toBe(evalRows[i]?.["due_date"]);
      expect(String(sqlRows[i]?.["adjusted_date"])).toBe(evalRows[i]?.["adjusted_date"]);
      expect(String(sqlRows[i]?.["note_copy"])).toBe(evalRows[i]?.["note_copy"]);
      expect(String(sqlRows[i]?.["note_status"])).toBe(evalRows[i]?.["note_status"]);
    }
  });

  it("explicitly rejects unsupported lanes, evidence_extract, abstain, mapping(abstain), and cascading dependencies with supported: false", () => {
    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("rejections-v1"),
      createdAt: "2026-03-01T00:00:00Z",
      keyColumns: [col("id")],
      predictorColumns: ["amount", "category", "flag"].map(col),
      columnPolicies: [
        makePolicy(
          "ai_delivery_date",
          { kind: "evidence_extract", field: "delivery_date" },
          { preferredLane: "lane2_ai_grounded", family: "evidence" },
        ),
        makePolicy(
          "human_review_col",
          { kind: "literal", value: "MANUAL" },
          { preferredLane: "lane3_human", family: "identity" },
        ),
        makePolicy(
          "lane1_with_evidence",
          {
            kind: "conditional",
            predicate: { kind: "compare_num", column: col("amount"), op: ">", threshold: 100 },
            thenExpr: { kind: "evidence_extract", field: "credit_amount" },
            elseExpr: { kind: "literal", value: "0" },
          },
          { preferredLane: "lane1_deterministic" },
        ),
        makePolicy(
          "lane1_with_abstain",
          {
            kind: "tiered_conditional",
            branches: [
              {
                predicate: { kind: "compare_str", column: col("flag"), op: "=", value: "YES" },
                expr: { kind: "abstain", reason: "Requires commercial sign-off" },
              },
            ],
            elseExpr: { kind: "literal", value: "AUTO" },
          },
          { preferredLane: "lane1_deterministic" },
        ),
        makePolicy(
          "mapping_with_abstain",
          {
            kind: "mapping",
            sourceColumn: col("category"),
            entries: { A: "ALPHA" },
            onUnmapped: "abstain",
          },
          { preferredLane: "lane1_deterministic", family: "mapping" },
        ),
        makePolicy(
          "downstream_of_unsupported",
          { kind: "dependency_ref", targetColumn: col("lane1_with_evidence") },
          { dependencyOrder: 1, dependsOn: ["lane1_with_evidence"] },
        ),
        makePolicy(
          "valid_col",
          { kind: "literal", value: "SUPPORTED" },
          { preferredLane: "lane1_deterministic" },
        ),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect });
    expect(exported.entries).toHaveLength(7);

    const byTarget = new Map<ColumnName, (typeof exported.entries)[number]>(
      exported.entries.map((e) => [e.targetColumn, e]),
    );

    expect(byTarget.get(col("ai_delivery_date"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/lane1_deterministic/),
    });
    expect(byTarget.get(col("human_review_col"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/lane3_human/),
    });
    expect(byTarget.get(col("lane1_with_evidence"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/evidence_extract/),
    });
    expect(byTarget.get(col("lane1_with_abstain"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/abstain/i),
    });
    expect(byTarget.get(col("mapping_with_abstain"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/abstain/i),
    });
    expect(byTarget.get(col("downstream_of_unsupported"))).toMatchObject({
      supported: false,
      unsupportedReason: expect.stringMatching(/unsupported target/i),
    });
    expect(byTarget.get(col("valid_col"))).toMatchObject({
      supported: true,
      sqlExpression: "'SUPPORTED'",
    });
  });

  it("rejects cyclic policy dependencies cleanly without looping", () => {
    const recipe: FrozenRecipe = {
      kind: "frozen_recipe_v1",
      recipeId: parseRecipeId("cycle-v1"),
      createdAt: "2026-03-01T00:00:00Z",
      keyColumns: [col("id")],
      predictorColumns: [],
      columnPolicies: [
        makePolicy(
          "col_a",
          { kind: "dependency_ref", targetColumn: col("col_b") },
          { dependsOn: ["col_b"] },
        ),
        makePolicy(
          "col_b",
          { kind: "dependency_ref", targetColumn: col("col_a") },
          { dependsOn: ["col_a"] },
        ),
      ],
    };

    const exported = exportRestrictedSql({ recipe, dialect });
    expect(exported.entries.every((e) => !e.supported)).toBe(true);
    expect(exported.entries[0]?.unsupportedReason).toMatch(/Cyclic dependency/i);
  });
});
