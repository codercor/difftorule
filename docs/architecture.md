# DiffToRule architecture

This document specifies the module boundaries, data contracts, safety invariants, and execution guarantees of `difftorule-core` and its surrounding workspace packages.

## Monorepo layout

The workspace organizes code by responsibility so the core rule engine runs identically in Node.js, the CLI, and browser environments with zero server dependency.

- `packages/core` (`difftorule-core`) contains pure TypeScript modules for ingestion, strict key alignment, diff extraction, typed IR, bounded synthesis, `Q(x)` ambiguity resolution, 3-lane DAG execution, deterministic LLM verification, holdout evaluation, and ANSI/Postgres SQL export.
- `packages/fixtures` (`difftorule-fixtures`) contains static CSV data and metadata for `bpi2019`, `supplier-rescheduling`, and `finance-reconciliation`, synced into TypeScript strings via `packages/fixtures/scripts/sync.mjs`.
- `packages/cli` (`difftorule`) provides a Commander CLI wrapping `difftorule-core` and Excel/CSV parsers (`papaparse`, `read-excel-file`, `write-excel-file`).
- `apps/web` (`difftorule-web`) provides a React 19 and Vite 6 client-side workbench running `difftorule-core` locally in browser memory.

## Input validation and limits

Boundary parsers in `packages/core/src/ingest.ts` and `packages/core/src/schemas.ts` convert untrusted CSV and JSON inputs into branded domain primitives (`ColumnName`, `BusinessKey`, `CycleId`, `RecipeId`, `EvidenceId`, `CandidateId`).

Hard resource bounds in `INPUT_LIMITS` (`packages/core/src/types.ts`) prevent combinatorial blowups in browser and CLI runs:

| Constant | Value | Enforcement point |
| --- | --- | --- |
| `MAX_ROWS` | `10,000` | `parseCsvTable`, `parseNotesCsv`, `tableFromRows` |
| `MAX_COLUMNS` | `50` | `validateHeaders` |
| `MAX_KEY_COLUMNS` | `3` | `validateSelectionContract` |
| `MAX_TARGET_COLUMNS` | `3` | `validateSelectionContract` |
| `MAX_PREDICTOR_COLUMNS` | `8` | `validateSelectionContract` |
| `MAX_ATOMIC_PREDICATES_PER_COL` | `256` | `buildNumericThresholds` |
| `PAIRWISE_SHORTLIST` | `32` | Pairwise `AND`/`OR` synthesis in `synthesizeCore` |
| `MAX_CANDIDATES_PER_TARGET` | `5,000` | `registerExpr` cap in `synthesizeCore` |

CSV ingestion runs `papaparse` with `dynamicTyping: false`. This disables automatic number conversion so leading-zero identifiers such as `00001001` or `00904101` and formatted decimals such as `1000.00` stay exact strings. Ingestion strips UTF-8 BOM prefixes, preserves intentional cell whitespace so `TRIM` rules remain learnable, and rejects non-rectangular rows, duplicate headers, empty headers, or malformed quotes.

`validateSelectionContract` guarantees at least one key column, checks all selected columns against table headers, forbids selecting a key column as a target column, and allows a target column to also act as a predictor for downstream chained rules.

## Strict key alignment and duplicate quarantine

The aligner in `packages/core/src/align.ts` matches rows by key. A unique key can still be wrong, so callers need to choose a stable business identifier.

For multi-column keys, `encodeCompositeKey` URL-encodes each part with `encodeURIComponent` and joins parts with `|`. This prevents boundary collisions where `("a|b", "c")` would otherwise match `("a", "b|c")`.

During alignment between raw and final tables:

1. If any key part is empty or whitespace-only, `alignTables` quarantines the row as `missing_key` with its `side` and `rowIndex`.
2. If a key appears more than once on either the raw side or the final side, `alignTables` quarantines the entire key group as `duplicate_key`. Positional fallback is forbidden even when raw and final duplicate counts match.
3. Case differences and leading/trailing whitespace on keys never fuzzy-match. Unmatched unique keys emit `structuralChanges` (`added` or `deleted`) rather than entering training pairs.
4. Matched unique pairs sort deterministically by `rawRow.rowIndex`, and `reorderedCount` records row movement between raw and final positions.

During `executeNextCycle`, duplicate and missing keys in incoming raw data are quarantined before rule execution and receive `BLOCK` verdicts under `lane3_human` for every target column.

## Pure typed IR and executor safety

DiffToRule represents all learned rules as serializable discriminated unions (`PredicateIR` and `ExprIR` in `packages/core/src/types.ts`) validated at boundaries by `PredicateIRSchema` and `ExprIRSchema` (`packages/core/src/schemas.ts`).

The interpreter in `packages/core/src/ir.ts` executes rules without `eval`, `Function`, or dynamic code generation. `evaluateExpr` returns an `EvalOutcome` union of either `{ kind: "value", value: string }` or `{ kind: "abstain", reason: string }`.

- `PredicateIR` covers numeric comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`), string equality (`=`, `!=`), `is_null`, and boolean `and`/`or` combinators using three-valued logic (`true`, `false`, `null`). Missing or non-numeric cells yield `null` rather than coercing blanks to `0`.
- `ExprIR` covers `identity`, `literal`, `text_normalize` (trim, prefix/suffix strip, upper/lower case), `mapping` (explicit lookup with `abstain` or `copy` fallback), `numeric_op` (`add`, `sub`, `mul` with fixed rounding), `date_offset`, `date_diff_days`, `conditional`, `tiered_conditional`, `dependency_ref`, `evidence_extract`, and `abstain`.
- `parseStrictNumber` rejects blank strings and non-finite numbers. `parseIsoDateUtcMs` accepts only valid UTC calendar dates in `YYYY-MM-DD` format.

## Bounded candidate enumeration and Q(x) scoring

Candidate synthesis in `packages/core/src/synthesize.ts` runs sequentially across selected target columns. When an earlier target column is also listed in `predictorColumns`, `runDiscoveryPipeline` populates `resolvedPredictorRows` from the top-ranked candidate so downstream rules train on predicted upstream values without leaking future final answers.

For each target column, `synthesizeCore` evaluates formulas up to `MAX_CANDIDATES_PER_TARGET` (`5,000`):

1. Identity, `TRIM`/`UPPER`/`LOWER` text normalizations, and observed target literals (when distinct target values are at most `12`).
2. `date_diff_days` across pairs of date predictors and `date_offset` for up to `8` observed day offsets per predictor.
3. `numeric_op` differences against constants (up to `4` per predictor) and column-to-column addition or subtraction.
4. Discrete majority-vote `mapping` expressions with `onUnmapped: "abstain"` for categorical columns with `2` to `12` distinct non-numeric values.
5. Binary `conditional` rules over discrete string predicates and numeric thresholds (`>=` and `<=`). Integer non-negative ranges within `256` steps scan every integer threshold exhaustively; larger or floating-point ranges sample observed values, midpoints, and integer neighbors and set `searchTruncated = true`.
6. Pairwise `AND`/`OR` combinations across the top `32` atomic predicates (`PAIRWISE_SHORTLIST`) only when no single-predicate rule achieves `0` training errors.
7. Ordered 3-class `tiered_conditional` rules across up to `32` thresholds when `3` to `5` target classes appear, ordering classes by predictor mean.

Evaluated rules sort deterministically by `(trainErrors asc, complexity asc, readableFormula asc)`. The engine retains all best-error candidates and near-optimal rules within `max(1, ceil(0.02 * pairs.length))` errors, up to `50` candidates per target, and groups behaviorally identical training vectors into `EquivalenceGroup` objects.

When multiple equivalence groups survive, `generateDistinguishingQuestion` (`packages/core/src/ambiguity.ts`) builds probes from real training rows plus single-field counterfactual perturbations around candidate thresholds (`threshold - 1`, `threshold`, `threshold + 1` anchored on the `4` closest real rows). Each probe scores candidate separation using:

$$Q(x) = \frac{N^2 - \sum_{v} |B_v|^2}{2}$$

where $N$ is the size of the active candidate pool and $|B_v|$ is the count of candidates predicting output $v$ on row $x$. Ties break deterministically by fewer changed fields from the anchor row, higher near-optimal $Q(x)$, smaller numeric delta, earlier predictor index, and lexicographic key hint.

`analyzeSingleRowFlipSensitivity` flips each training row's target label one at a time (up to `80` rows) and reruns synthesis to flag fragile policies where a single labeling error explodes the perfect-rule count or drops the true rule out of zero-error status.

## Three-lane DAG and permission gate

Before freezing a recipe, `buildFrozenRecipe` calls `sortColumnPoliciesTopological` (`packages/core/src/lanes.ts`) to validate the column dependency graph. The topological sorter rejects duplicate target policies, self-dependencies, cyclic dependencies, and future-value leakage where a policy references another target column without declaring it in `dependsOn` or assigns a lower `dependencyOrder` than its dependency.

During `executeNextCycle` (`packages/core/src/engine.ts`), every matched row evaluates policies in topological order. Each cell passes through `evaluatePermissionGate` (`packages/core/src/lanes.ts`), which enforces strict separation between execution lane and permission verdict:

1. Quarantined duplicate or missing keys force `lane3_human` and `BLOCK`.
2. Exact `(cycleId, key, targetColumn)` entries in `datedExceptions` resolve as `lane3_human` (`ALLOW` when signed off as `mistake`, `dated_exception`, or `recurring_policy`; `REVIEW` when `unresolved`). Exceptions never generalize to other keys or future cycles.
3. Unresolved upstream target dependencies force downstream dependent columns into `lane3_human` and `REVIEW`, preventing cascading errors.
4. Evidence extractions from `lane2_ai_grounded` that fail verification or abstain force `lane3_human` and `REVIEW`. Verified extractions obtain `ALLOW` only if `policy.humanApprovedAutoApply` is `true`; otherwise they remain `REVIEW`.
5. Deterministic `lane1_deterministic` evaluations return `ALLOW` when `policy.humanApprovedAutoApply` is `true` and the expression produces a concrete value, or `lane3_human` and `REVIEW` if the expression abstains.

## Verbatim quote and quantity verification in llm-adapter.ts

Lane 2 evidence extraction runs through the `EvidenceExtractor` interface (`OpenAICompatibleExtractor` for live endpoints and `RecordedEvidenceExtractor` for offline deterministic replay). `OpenAICompatibleExtractor` uses `temperature: 0`, enforces JSON output, applies an `AbortController` timeout (`15,000` ms default), and turns any HTTP error, timeout, or invalid JSON payload into a safe `abstained: true` proposal.

Every proposal from either extractor must pass `verifyExtractionProposal` in `packages/core/src/llm-adapter.ts` before entering the permission gate:

1. **Schema check.** `parseExtractionProposal` validates required fields and branded IDs.
2. **Verbatim quote check.** `quotedSpan.trim()` must be non-empty and must appear as an exact substring inside the matched `EvidenceNote.text` for that `businessKey`.
3. **Multi-note conflict check.** If multiple notes exist for the same `businessKey`, any secondary note from a different `source` or matching conflict patterns (`do not auto-escalate`, `executive sign-off`, `waiver instead`, `hold pending`, `schedule tbd`) forces `verified: false` and records `conflictingEvidenceIds`.
4. **Quantity conservation check.** When `extractedQuantities` is nonempty and an expected total (`expectedTotalQuantity` or `ordered_qty` / `gross_amount`) is present, `Math.abs(sum - expectedTotal) <= 1e-6` must hold. Mismatches such as `180 + 90 = 270` against `300` fail verification and escalate to human review.

An empty quantity list bypasses the sum check. A verified quote can still omit an important fact, leaving the rule in effect. The [local comparison](benchmark-report.md#three-arm-model-comparison) reproduces this case.

## Restricted SQL export parity

`exportRestrictedSql` (`packages/core/src/sql-export.ts`) translates `FrozenRecipe` policies into deterministic ANSI/Postgres SQL queries chained through `stage_0`, `stage_1`, and subsequent CTEs matching topological dependency stages. Pass `dialect: "snowflake"` to the core exporter to emit Snowflake `DATEDIFF` and `DATEADD` expressions for day arithmetic instead of the ANSI/Postgres date operators. Existing callers without this option retain the same output. The parity suite covers both modes using its SQLite date-syntax adaptation; these are offline equivalent-expression checks, not execution on a live Snowflake warehouse.

To prevent silent semantic drift between TypeScript and SQL execution, the compiler rejects unsupported policies explicitly with `supported: false` and an `unsupportedReason`:

- Any policy whose `preferredLane` is not `lane1_deterministic`.
- Any `evidence_extract` or `abstain` node anywhere inside the expression tree.
- Any `mapping` expression with `onUnmapped: "abstain"`.
- Any cyclic dependency or any downstream policy that depends on an unsupported upstream target.

`packages/core/test/sql-parity.test.ts` executes exported SQL inside Node's built-in `node:sqlite` (`DatabaseSync`) after adapting ANSI date arithmetic to SQLite date functions and asserts exact row-by-row output parity with `evaluateExpr` across all supported IR and predicate variants.

## Epistemic labeling rules

Every `TableData` and `CellDecisionTrace` carries an `EvidenceEpistemicTag` (`observed`, `illustrative`, `measured`, `recorded_model`, or `live_model`) defined in `packages/core/src/types.ts`:

- `observed` marks raw historical operational measurements such as BPI Challenge 2019 daily counts.
- `illustrative` marks authored demonstration policies and operational packs (`high_volume_flag`, `supplier-rescheduling`, `finance-reconciliation`).
- `measured` marks deterministic outputs produced by `difftorule-core` execution and test suites.
- `recorded_model` marks deterministic replay outputs from `RecordedEvidenceExtractor`.
- `live_model` marks outputs retrieved from a live `OpenAICompatibleExtractor` endpoint.

Documentation, benchmark tables, and UI traces preserve these distinctions so illustrative demonstrations and recorded replays are never presented as observed production outcomes or live model runs.
