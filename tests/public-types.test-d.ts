import { describe, expectTypeOf, it } from "vitest";
import {
  BaseRepository,
  type ColumnScope,
  type CondFields,
  type ExpressionValue,
  type InferModel,
  Model,
  type Operand,
  type OperatorsFor,
  type OrderedOperators,
  type Params,
  type SetBranch,
  type SourceColumns,
  type SourceMap,
  type SqlExpression,
  SqliteDialect,
  type StringOperators,
  type UpdatedRows,
  type WhereArg,
  column,
  select,
  sql,
} from "../src/index.js";
import type {
  CheckIR,
  FailureDetails,
  IndexIR,
  MigrationDirection,
  MigrationFailed,
  RenderContext,
  RepairFix,
  TableIR,
} from "../src/migrations/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
  name = column.text();
}

describe("the types a public signature mentions can be named", () => {
  it("by a dialect that extends the compiler", () => {
    class Traced extends SqliteDialect {
      protected override renderExpression(
        expr: SqlExpression,
        params: Params,
        scope: ColumnScope,
      ): string {
        return super.renderExpression(expr, params, scope);
      }
    }
    expectTypeOf(new Traced().name).toEqualTypeOf<SqliteDialect["name"]>();
    expectTypeOf<ColumnScope["sources"]>().toEqualTypeOf<SourceMap>();
    expectTypeOf<ReturnType<SourceMap["get"]>>().toEqualTypeOf<
      SourceColumns | undefined
    >();
  });

  it("by a repository that wraps an update", () => {
    class Audited extends BaseRepository<typeof User> {
      protected override applyUpdate(
        input: WhereArg<InferModel<typeof User>>,
        set: Partial<InferModel<typeof User>>,
        wantRows: boolean,
      ): Promise<UpdatedRows<InferModel<typeof User>>> {
        return super.applyUpdate(input, set, wantRows);
      }
    }
    expectTypeOf<Audited>().toExtend<BaseRepository<typeof User>>();
  });

  it("by a helper that builds a condition, a union or a migration", () => {
    expectTypeOf<OperatorsFor<number>>().toEqualTypeOf<OrderedOperators<number>>();
    expectTypeOf<OperatorsFor<string>>().toEqualTypeOf<StringOperators<string>>();
    expectTypeOf(sql.now()).toExtend<Operand<Date>>();
    expectTypeOf<ExpressionValue<1>>().toBeUnknown();
    expectTypeOf<CondFields["kind"]>().toEqualTypeOf<"fields">();
    expectTypeOf(select(User)).toExtend<SetBranch<InferModel<typeof User>>>();
    expectTypeOf<TableIR["checks"]>().toEqualTypeOf<readonly CheckIR[]>();
    expectTypeOf<TableIR["indexes"]>().toEqualTypeOf<readonly IndexIR[]>();
    expectTypeOf<MigrationFailed["direction"]>().toEqualTypeOf<MigrationDirection>();
    expectTypeOf<[FailureDetails, RenderContext, RepairFix]>().not.toBeAny();
  });
});
