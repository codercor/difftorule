# difftorule-core

TypeScript engine for matching spreadsheet rows, comparing candidate rules and compiling supported expressions to SQL.

## Install

```bash
npm install difftorule-core
```

Requires Node.js `>=20.0.0` or any modern browser worker environment.

## Capabilities

- **Strict key alignment (`alignTables`):** Aligns before/after CSV tables using URL-encoded composite keys without positional fallback and quarantines `duplicate_key` and `missing_key` rows.
- **Typed zero-`eval` IR (`evaluateExpr`):** Evaluates identity, text normalization, categorical mappings, arithmetic, ISO date differences/offsets, binary conditionals, pairwise `AND`/`OR` rules, and 3-class `tiered_conditional` programs.
- **Ambiguity resolution (`generateDistinguishingQuestion`):** Clusters surviving rules into equivalence groups and looks for a row where candidates disagree.
- **Three-lane DAG execution (`executeNextCycle`):** Routes cells through `lane1_deterministic`, `lane2_ai_grounded`, and `lane3_human` with an independent `evaluatePermissionGate` (`ALLOW`, `REVIEW`, `BLOCK`).
- **Deterministic note verifier:** Checks quoted text against the source, detects conflicting directives and checks nonempty quantity lists against totals. Empty lists skip the quantity check. See the [observed failure](https://github.com/codercor/difftorule/blob/main/docs/benchmark-report.md#three-arm-model-comparison).
- **Restricted SQL export (`exportRestrictedSql`):** Compiles deterministic `lane1_deterministic` policies into ANSI/Postgres CTE SQL by default and rejects unsafe fallbacks. Pass `dialect: "snowflake"` to `exportRestrictedSql` to emit Snowflake day arithmetic (`DATEDIFF` and `DATEADD`).

## European CSV and SAP IBP planning views

`parseCsvTable` and `parseNotesCsv` accept UTF-8 CSV with a BOM, semicolons or commas. A decimal comma stays in the original string. Convert numeric formats explicitly before numeric rule discovery.

Use `normalizeSapIbpPlanningView` for a wide planning view with metadata lines above its grid. List every leading dimension in source order. Each remaining header must be a distinct, nonempty period. The adapter produces a flat `TableData` with the original dimension names plus `period` and `value`.

```ts
import { normalizeSapIbpPlanningView, validateSelectionContract } from "difftorule-core";

const table = normalizeSapIbpPlanningView({
  csvText,
  cycleId: "plan-1",
  epistemicTag: "illustrative",
  dimensionColumns: ["Material ID", "Location ID"],
});
const { keys } = validateSelectionContract({
  table,
  keyColumns: ["Material ID", "Location ID", "period"],
  targetColumns: ["value"],
});
```

The [synthetic sample](https://github.com/codercor/difftorule/blob/main/packages/fixtures/sap-ibp/planning-view.csv) expands two materials across three periods into six rows. Alignment encodes the first key as `00001001|PL01|2026%2F01`. Blank quantities stay distinct from zero. Missing and duplicate IDs remain available for quarantine. The 10,000-row limit applies after expansion.

For Excel, pass `sheetRows` from a decoded worksheet in place of `csvText`. Store identifiers as text in Excel. A numeric cell with display-only zero padding has already lost those zeros when decoded. CSV detection accepts comma, semicolon or tab. Use the optional `delimiter` argument to specify one explicitly.

## Browser support

`difftorule-core` imports no `node:*` APIs and runs in Node.js and browser workers.

## Links

- CLI (`difftorule`): [https://www.npmjs.com/package/difftorule](https://www.npmjs.com/package/difftorule)
- Architecture spec: [https://github.com/codercor/difftorule/blob/main/docs/architecture.md](https://github.com/codercor/difftorule/blob/main/docs/architecture.md)
- Live browser workbench: [https://codercor.github.io/difftorule/](https://codercor.github.io/difftorule/)
