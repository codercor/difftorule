import type {
  ApprovedColumnPolicy,
  ColumnName,
  ExprIR,
  FrozenRecipe,
  PredicateIR,
  SqlExportEntry,
  SqlExportResult,
} from "./types.js";

export type SqlDialect = "ansi" | "snowflake";

type SqlValueType = "string" | "numeric" | "date";

type CompileExprOutcome =
  | { readonly ok: true; readonly sql: string; readonly valueType: SqlValueType }
  | { readonly ok: false; readonly reason: string };

type CompilePredicateOutcome =
  | { readonly ok: true; readonly sql: string }
  | { readonly ok: false; readonly reason: string };

interface CompiledPolicyPlan {
  readonly policy: ApprovedColumnPolicy;
  readonly entry: SqlExportEntry;
  readonly valueType?: SqlValueType;
  readonly stageIndex?: number;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function sqlStringLiteral(value: string): string {
  return `'${escapeSqlString(value)}'`;
}

function formatSqlNumber(value: number): string {
  return Object.is(value, -0) ? "0" : String(value);
}

function numericCastSql(columnSql: string): string {
  return `CAST(NULLIF(TRIM(CAST(${columnSql} AS VARCHAR)), '') AS DOUBLE PRECISION)`;
}

function dateCastSql(columnSql: string): string {
  return `CAST(NULLIF(TRIM(CAST(${columnSql} AS VARCHAR)), '') AS DATE)`;
}

function wrapAsVarcharIfNeeded(sql: string, valueType: SqlValueType): string {
  return valueType === "string" ? sql : `CAST((${sql}) AS VARCHAR)`;
}

function collectPredicateColumns(predicate: PredicateIR, out: Set<ColumnName>): void {
  switch (predicate.kind) {
    case "compare_num":
    case "compare_str":
    case "is_null":
      out.add(predicate.column);
      return;
    case "and":
    case "or":
      collectPredicateColumns(predicate.left, out);
      collectPredicateColumns(predicate.right, out);
      return;
    default: {
      const _exhaustive: never = predicate;
      return _exhaustive;
    }
  }
}

function collectExprColumns(expr: ExprIR, out: Set<ColumnName>, depRefs: Set<ColumnName>): void {
  switch (expr.kind) {
    case "identity":
    case "text_normalize":
    case "mapping":
    case "date_offset":
      out.add(expr.sourceColumn);
      return;
    case "literal":
    case "abstain":
      return;
    case "numeric_op":
      out.add(expr.leftColumn);
      if (expr.operand.kind === "column") {
        out.add(expr.operand.column);
      }
      return;
    case "date_diff_days":
      out.add(expr.endColumn);
      out.add(expr.startColumn);
      return;
    case "conditional":
      collectPredicateColumns(expr.predicate, out);
      collectExprColumns(expr.thenExpr, out, depRefs);
      collectExprColumns(expr.elseExpr, out, depRefs);
      return;
    case "tiered_conditional":
      for (const branch of expr.branches) {
        collectPredicateColumns(branch.predicate, out);
        collectExprColumns(branch.expr, out, depRefs);
      }
      collectExprColumns(expr.elseExpr, out, depRefs);
      return;
    case "dependency_ref":
      out.add(expr.targetColumn);
      depRefs.add(expr.targetColumn);
      return;
    case "evidence_extract":
      if (expr.expectedTotalColumn !== undefined) {
        out.add(expr.expectedTotalColumn);
      }
      return;
    default: {
      const _exhaustive: never = expr;
      return _exhaustive;
    }
  }
}

function compilePredicate(predicate: PredicateIR): CompilePredicateOutcome {
  switch (predicate.kind) {
    case "compare_num": {
      const op = predicate.op === "!=" ? "<>" : predicate.op;
      const lhs = numericCastSql(quoteIdent(predicate.column));
      return {
        ok: true,
        sql: `${lhs} ${op} ${formatSqlNumber(predicate.threshold)}`,
      };
    }
    case "compare_str": {
      const op = predicate.op === "=" ? "=" : "<>";
      return {
        ok: true,
        sql: `${quoteIdent(predicate.column)} ${op} ${sqlStringLiteral(predicate.value)}`,
      };
    }
    case "is_null": {
      const col = quoteIdent(predicate.column);
      return predicate.negated
        ? { ok: true, sql: `(${col} IS NOT NULL AND TRIM(CAST(${col} AS VARCHAR)) <> '')` }
        : { ok: true, sql: `(${col} IS NULL OR TRIM(CAST(${col} AS VARCHAR)) = '')` };
    }
    case "and":
    case "or": {
      const left = compilePredicate(predicate.left);
      if (!left.ok) return left;
      const right = compilePredicate(predicate.right);
      if (!right.ok) return right;
      const joiner = predicate.kind === "and" ? "AND" : "OR";
      return { ok: true, sql: `(${left.sql} ${joiner} ${right.sql})` };
    }
    default: {
      const _exhaustive: never = predicate;
      return _exhaustive;
    }
  }
}

function compileExpr(
  expr: ExprIR,
  upstreamTypes: ReadonlyMap<ColumnName, SqlValueType>,
  currentTarget: ColumnName,
  dialect: SqlDialect,
): CompileExprOutcome {
  switch (expr.kind) {
    case "identity":
      return { ok: true, sql: quoteIdent(expr.sourceColumn), valueType: "string" };

    case "literal":
      return { ok: true, sql: sqlStringLiteral(expr.value), valueType: "string" };

    case "text_normalize": {
      let current = quoteIdent(expr.sourceColumn);
      if (expr.trim) {
        current = `TRIM(${current})`;
      }
      if (expr.stripPrefix !== undefined && expr.stripPrefix.length > 0) {
        const prefixLen = expr.stripPrefix.length;
        const prefixLit = sqlStringLiteral(expr.stripPrefix);
        current = `CASE WHEN SUBSTR(${current}, 1, ${prefixLen}) = ${prefixLit} THEN SUBSTR(${current}, ${prefixLen + 1}) ELSE ${current} END`;
      }
      if (expr.stripSuffix !== undefined && expr.stripSuffix.length > 0) {
        const suffixLen = expr.stripSuffix.length;
        const suffixLit = sqlStringLiteral(expr.stripSuffix);
        current = `CASE WHEN LENGTH(${current}) >= ${suffixLen} AND SUBSTR(${current}, LENGTH(${current}) - ${suffixLen - 1}, ${suffixLen}) = ${suffixLit} THEN SUBSTR(${current}, 1, LENGTH(${current}) - ${suffixLen}) ELSE ${current} END`;
      }
      if (expr.casing === "upper") {
        current = `UPPER(${current})`;
      } else if (expr.casing === "lower") {
        current = `LOWER(${current})`;
      }
      return { ok: true, sql: current, valueType: "string" };
    }

    case "mapping": {
      if (expr.onUnmapped === "abstain") {
        return {
          ok: false,
          reason: `Mapping on "${expr.sourceColumn}" uses "abstain" fallback for unmapped values, which cannot be exported safely to SQL.`,
        };
      }
      const entries = Object.entries(expr.entries).sort(([a], [b]) => a.localeCompare(b));
      const col = quoteIdent(expr.sourceColumn);
      if (entries.length === 0) {
        return { ok: true, sql: col, valueType: "string" };
      }
      const whenClauses = entries
        .map(([k, v]) => `WHEN ${sqlStringLiteral(k)} THEN ${sqlStringLiteral(v)}`)
        .join(" ");
      return {
        ok: true,
        sql: `CASE ${col} ${whenClauses} ELSE ${col} END`,
        valueType: "string",
      };
    }

    case "numeric_op": {
      const leftSql = numericCastSql(quoteIdent(expr.leftColumn));
      const rightSql =
        expr.operand.kind === "constant"
          ? formatSqlNumber(expr.operand.value)
          : numericCastSql(quoteIdent(expr.operand.column));
      const opSym = expr.op === "add" ? "+" : expr.op === "sub" ? "-" : "*";
      const precision = expr.precision ?? 2;
      return {
        ok: true,
        sql: `ROUND(CAST((${leftSql} ${opSym} ${rightSql}) AS DECIMAL(38, 8)), ${precision})`,
        valueType: "numeric",
      };
    }

    case "date_offset": {
      const baseDate = dateCastSql(quoteIdent(expr.sourceColumn));
      if (dialect === "snowflake") {
        return {
          ok: true,
          sql: `DATEADD('day', ${expr.offsetDays}, ${baseDate})`,
          valueType: "date",
        };
      }
      if (expr.offsetDays === 0) {
        return { ok: true, sql: baseDate, valueType: "date" };
      }
      const op = expr.offsetDays > 0 ? "+" : "-";
      return {
        ok: true,
        sql: `CAST((${baseDate} ${op} ${Math.abs(expr.offsetDays)}) AS DATE)`,
        valueType: "date",
      };
    }

    case "date_diff_days": {
      const endDate = dateCastSql(quoteIdent(expr.endColumn));
      const startDate = dateCastSql(quoteIdent(expr.startColumn));
      return {
        ok: true,
        sql: dialect === "snowflake"
          ? `DATEDIFF('day', ${startDate}, ${endDate})`
          : `(${endDate} - ${startDate})`,
        valueType: "numeric",
      };
    }

    case "conditional": {
      const pred = compilePredicate(expr.predicate);
      if (!pred.ok) return pred;
      const thenBranch = compileExpr(expr.thenExpr, upstreamTypes, currentTarget, dialect);
      if (!thenBranch.ok) return thenBranch;
      const elseBranch = compileExpr(expr.elseExpr, upstreamTypes, currentTarget, dialect);
      if (!elseBranch.ok) return elseBranch;

      const unifiedType: SqlValueType =
        thenBranch.valueType === elseBranch.valueType ? thenBranch.valueType : "string";
      const thenSql =
        unifiedType === "string"
          ? wrapAsVarcharIfNeeded(thenBranch.sql, thenBranch.valueType)
          : thenBranch.sql;
      const elseSql =
        unifiedType === "string"
          ? wrapAsVarcharIfNeeded(elseBranch.sql, elseBranch.valueType)
          : elseBranch.sql;

      return {
        ok: true,
        sql: `CASE WHEN ${pred.sql} THEN ${thenSql} ELSE ${elseSql} END`,
        valueType: unifiedType,
      };
    }

    case "tiered_conditional": {
      if (expr.branches.length === 0) {
        return compileExpr(expr.elseExpr, upstreamTypes, currentTarget, dialect);
      }
      const compiledBranches: { predSql: string; exprSql: string; valueType: SqlValueType }[] = [];
      for (const branch of expr.branches) {
        const pred = compilePredicate(branch.predicate);
        if (!pred.ok) return pred;
        const outcome = compileExpr(branch.expr, upstreamTypes, currentTarget, dialect);
        if (!outcome.ok) return outcome;
        compiledBranches.push({
          predSql: pred.sql,
          exprSql: outcome.sql,
          valueType: outcome.valueType,
        });
      }
      const elseOutcome = compileExpr(expr.elseExpr, upstreamTypes, currentTarget, dialect);
      if (!elseOutcome.ok) return elseOutcome;

      const allSameType = compiledBranches.every((b) => b.valueType === elseOutcome.valueType);
      const unifiedType: SqlValueType = allSameType ? elseOutcome.valueType : "string";

      const whenParts = compiledBranches.map((b) => {
        const branchSql =
          unifiedType === "string" ? wrapAsVarcharIfNeeded(b.exprSql, b.valueType) : b.exprSql;
        return `WHEN ${b.predSql} THEN ${branchSql}`;
      });
      const elseSql =
        unifiedType === "string"
          ? wrapAsVarcharIfNeeded(elseOutcome.sql, elseOutcome.valueType)
          : elseOutcome.sql;

      return {
        ok: true,
        sql: `CASE ${whenParts.join(" ")} ELSE ${elseSql} END`,
        valueType: unifiedType,
      };
    }

    case "dependency_ref": {
      if (expr.targetColumn === currentTarget) {
        return {
          ok: false,
          reason: `Policy for "${currentTarget}" contains a self-referential dependency_ref.`,
        };
      }
      const upstreamType = upstreamTypes.get(expr.targetColumn);
      if (upstreamType === undefined) {
        return {
          ok: false,
          reason: `Unresolved or unsupported upstream dependency "${expr.targetColumn}".`,
        };
      }
      return {
        ok: true,
        sql: quoteIdent(expr.targetColumn),
        valueType: upstreamType,
      };
    }

    case "evidence_extract":
      return {
        ok: false,
        reason: `Operation "evidence_extract" (${expr.field}) requires unstructured evidence and cannot be exported to SQL.`,
      };

    case "abstain":
      return {
        ok: false,
        reason: `Explicit "abstain" expression (${expr.reason}) cannot be exported as deterministic SQL.`,
      };

    default: {
      const _exhaustive: never = expr;
      return _exhaustive;
    }
  }
}

function resolveUpstreamDependencies(
  policy: ApprovedColumnPolicy,
  policyByTarget: ReadonlyMap<ColumnName, ApprovedColumnPolicy>,
): readonly ColumnName[] {
  const referencedCols = new Set<ColumnName>();
  const depRefs = new Set<ColumnName>();
  collectExprColumns(policy.expr, referencedCols, depRefs);

  const deps = new Set<ColumnName>();
  for (const dep of policy.dependsOn) {
    if (dep !== policy.targetColumn && policyByTarget.has(dep)) {
      deps.add(dep);
    }
  }
  for (const ref of depRefs) {
    deps.add(ref);
  }
  for (const col of referencedCols) {
    if (col === policy.targetColumn) {
      continue;
    }
    const candidate = policyByTarget.get(col);
    if (candidate !== undefined && candidate.dependencyOrder <= policy.dependencyOrder) {
      deps.add(col);
    }
  }
  return [...deps];
}

export function exportRestrictedSql(options: {
  recipe: FrozenRecipe;
  sourceTableName?: string;
  dialect?: SqlDialect;
}): SqlExportResult {
  const { recipe, dialect = "ansi" } = options;
  const sourceTableName = options.sourceTableName?.trim() || "raw_input";

  const policyByTarget = new Map<ColumnName, ApprovedColumnPolicy>();
  for (const policy of recipe.columnPolicies) {
    policyByTarget.set(policy.targetColumn, policy);
  }

  const orderedPolicies = recipe.columnPolicies
    .map((policy, originalIndex) => ({ policy, originalIndex }))
    .sort((a, b) =>
      a.policy.dependencyOrder !== b.policy.dependencyOrder
        ? a.policy.dependencyOrder - b.policy.dependencyOrder
        : a.originalIndex - b.originalIndex,
    );

  const planByTarget = new Map<ColumnName, CompiledPolicyPlan>();
  const upstreamTypes = new Map<ColumnName, SqlValueType>();
  const stageByTarget = new Map<ColumnName, number>();

  const remaining = [...orderedPolicies];
  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < remaining.length; ) {
      const item = remaining[i];
      if (item === undefined) {
        i += 1;
        continue;
      }
      const { policy } = item;
      const deps = resolveUpstreamDependencies(policy, policyByTarget);
      const unresolvedDep = deps.find(
        (d) => policyByTarget.has(d) && !planByTarget.has(d),
      );
      if (unresolvedDep !== undefined) {
        i += 1;
        continue;
      }

      remaining.splice(i, 1);
      progressed = true;

      if (policy.preferredLane !== "lane1_deterministic") {
        planByTarget.set(policy.targetColumn, {
          policy,
          entry: {
            targetColumn: policy.targetColumn,
            supported: false,
            unsupportedReason: `Policy for "${policy.targetColumn}" uses lane "${policy.preferredLane}"; only "lane1_deterministic" can be exported to SQL.`,
          },
        });
        continue;
      }

      const failedDep = deps.find((d) => {
        const depPlan = planByTarget.get(d);
        return depPlan !== undefined && !depPlan.entry.supported;
      });
      if (failedDep !== undefined) {
        const depReason = planByTarget.get(failedDep)?.entry.unsupportedReason ?? "Unsupported dependency";
        planByTarget.set(policy.targetColumn, {
          policy,
          entry: {
            targetColumn: policy.targetColumn,
            supported: false,
            unsupportedReason: `Depends on unsupported target "${failedDep}": ${depReason}`,
          },
        });
        continue;
      }

      const compiled = compileExpr(policy.expr, upstreamTypes, policy.targetColumn, dialect);
      if (!compiled.ok) {
        planByTarget.set(policy.targetColumn, {
          policy,
          entry: {
            targetColumn: policy.targetColumn,
            supported: false,
            unsupportedReason: compiled.reason,
          },
        });
        continue;
      }

      let stageIndex = 0;
      for (const dep of deps) {
        const depStage = stageByTarget.get(dep);
        if (depStage !== undefined && depStage + 1 > stageIndex) {
          stageIndex = depStage + 1;
        }
      }

      upstreamTypes.set(policy.targetColumn, compiled.valueType);
      stageByTarget.set(policy.targetColumn, stageIndex);
      planByTarget.set(policy.targetColumn, {
        policy,
        entry: {
          targetColumn: policy.targetColumn,
          supported: true,
          sqlExpression: compiled.sql,
        },
        valueType: compiled.valueType,
        stageIndex,
      });
    }
  }

  for (const item of remaining) {
    planByTarget.set(item.policy.targetColumn, {
      policy: item.policy,
      entry: {
        targetColumn: item.policy.targetColumn,
        supported: false,
        unsupportedReason: `Cyclic dependency detected involving target "${item.policy.targetColumn}".`,
      },
    });
  }

  const entries: SqlExportEntry[] = recipe.columnPolicies.map((policy) => {
    const plan = planByTarget.get(policy.targetColumn);
    return (
      plan?.entry ?? {
        targetColumn: policy.targetColumn,
        supported: false,
        unsupportedReason: `Policy "${policy.targetColumn}" was not compiled.`,
      }
    );
  });

  const supportedPlans = orderedPolicies
    .map(({ policy }) => planByTarget.get(policy.targetColumn))
    .filter((plan): plan is CompiledPolicyPlan => plan !== undefined && plan.entry.supported);

  const headerComment = [
    `-- Generated by DiffToRule restricted SQL export (recipe: ${recipe.recipeId})`,
    ...(dialect === "snowflake"
      ? ["-- Dialect: Snowflake (DATEDIFF and DATEADD for day arithmetic)."]
      : [
          `-- Dialect notes: ISO day diff uses ANSI/Postgres (CAST(end AS DATE) - CAST(start AS DATE));`,
          `-- Snowflake equivalent: DATEDIFF('day', CAST(start AS DATE), CAST(end AS DATE)) and DATEADD('day', N, CAST(col AS DATE)).`,
        ]),
  ].join("\n");

  if (supportedPlans.length === 0) {
    return {
      recipeId: recipe.recipeId,
      modelSql: `${headerComment}\n-- No deterministic Lane 1 SQL-exportable policies in recipe "${recipe.recipeId}".`,
      entries,
    };
  }

  const baseColumns: ColumnName[] = [];
  const baseColumnSet = new Set<ColumnName>();
  const addBaseColumn = (col: ColumnName): void => {
    if (!baseColumnSet.has(col)) {
      baseColumnSet.add(col);
      baseColumns.push(col);
    }
  };

  for (const col of recipe.keyColumns) addBaseColumn(col);
  for (const col of recipe.predictorColumns) addBaseColumn(col);
  for (const plan of supportedPlans) {
    const referenced = new Set<ColumnName>();
    const depRefs = new Set<ColumnName>();
    collectExprColumns(plan.policy.expr, referenced, depRefs);
    for (const col of referenced) {
      addBaseColumn(col);
    }
  }

  const maxStage = supportedPlans.reduce(
    (acc, plan) => Math.max(acc, plan.stageIndex ?? 0),
    0,
  );

  let currentColumns = [...baseColumns];
  const stageQueries: { cteName: string; selectSql: string }[] = [];

  for (let stage = 0; stage <= maxStage; stage += 1) {
    const stagePlans = supportedPlans.filter((p) => (p.stageIndex ?? 0) === stage);
    const stageTargetSet = new Set<ColumnName>(stagePlans.map((p) => p.policy.targetColumn));
    const passthrough = currentColumns.filter((c) => !stageTargetSet.has(c));

    const selectItems: string[] = [
      ...passthrough.map((c) => `  ${quoteIdent(c)}`),
      ...stagePlans.map(
        (p) => `  ${p.entry.sqlExpression ?? "NULL"} AS ${quoteIdent(p.policy.targetColumn)}`,
      ),
    ];

    const fromTarget = stage === 0 ? sourceTableName : `stage_${stage - 1}`;
    const selectSql = `SELECT\n${selectItems.join(",\n")}\nFROM ${fromTarget}`;
    stageQueries.push({ cteName: `stage_${stage}`, selectSql });
    currentColumns = [...passthrough, ...stagePlans.map((p) => p.policy.targetColumn)];
  }

  if (stageQueries.length === 1) {
    const onlyStage = stageQueries[0];
    return {
      recipeId: recipe.recipeId,
      modelSql: `${headerComment}\n${onlyStage?.selectSql ?? ""}`,
      entries,
    };
  }

  const cteBlocks = stageQueries.map(
    (s) => `${s.cteName} AS (\n${s.selectSql.replace(/^/gm, "  ")}\n)`,
  );
  const lastCte = stageQueries[stageQueries.length - 1]?.cteName ?? "stage_0";
  const modelSql = `${headerComment}\nWITH ${cteBlocks.join(",\n")}\nSELECT * FROM ${lastCte}`;

  return {
    recipeId: recipe.recipeId,
    modelSql,
    entries,
  };
}
