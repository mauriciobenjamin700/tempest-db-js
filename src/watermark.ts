/**
 * tempest-db-js — the clock of a delta sync: how far a pull has read, and which rows
 * changed after that.
 *
 * `updatedAt` says when a row was **written**, and a pull sees it when it is
 * **committed**. A client that kept the time of its last pull would ask for rows
 * written after it, and lose the ones a slow transaction wrote before and committed
 * later. The watermark is therefore the oldest instant a row may still turn up with.
 */

import type { AsyncSession } from "./engine.js";
import {
  type Dialect,
  type Expression,
  Model,
  type ModelClass,
  type WhereArg,
  type WhereInput,
  and,
  cast,
  column,
  fn,
  max,
  min,
  or,
  select,
  val,
} from "./index.js";
import { dateTexts } from "./sqlite-instant.js";

let activityModel: ModelClass | null = null;

/**
 * PostgreSQL's view of the running sessions, with the columns the watermark reads.
 *
 * `Model` is read when this runs, not while the module loads: this module and
 * `index` import each other.
 *
 * @returns The model, built once.
 */
function activity(): ModelClass {
  const Base: typeof Model = Model;
  activityModel ??= class extends Base {
    static override tablename = "pg_stat_activity";
    pid = column.integer().primaryKey();
    database = column.text().name("datname");
    kind = column.text().name("backend_type");
    startedAt = column.timestamp({ timezone: true }).name("xact_start");
  };
  return activityModel;
}

/**
 * The instant to ask for changes after, next time.
 *
 * On PostgreSQL the older of the database's clock and the start of the oldest
 * transaction a client has open there, since `now()` is the start of a transaction.
 * Elsewhere this process's clock. One millisecond less in both cases: rows are
 * compared by whole milliseconds, and one written in the same one is not **after** it.
 *
 * Read it before the rows. A transaction that ends in between is then either in the
 * rows, or older than nothing the watermark skips.
 *
 * @param session The session the pull reads from.
 * @returns The watermark.
 */
export async function readWatermark(session: AsyncSession): Promise<Date> {
  if (session.dialectName !== "postgresql") return new Date(Date.now() - 1);
  const { oldest, clock } = (await session
    .execute(
      select(activity())
        .where({
          kind: "client backend",
          database: fn.call("current_database"),
        } as WhereInput)
        .aggregate([], {
          oldest: min("startedAt"),
          clock: max(fn.call("clock_timestamp")),
        }),
    )
    .one()) as unknown as { oldest: Date | null; clock: Date };
  const now: number = new Date(clock).getTime();
  return new Date(Math.min(now, oldest?.getTime() ?? now) - 1);
}

/**
 * The condition for "this instant is after that one".
 *
 * On SQLite a row whose default is `CURRENT_TIMESTAMP` holds no milliseconds, so the
 * second it was written in is all that is known of it. A plain `gt` takes it for the
 * start of that second; here it is matched from the start of the second: one of those
 * rows may come back twice, and none is missed. The bound both ranges share stands on
 * its own, so an index on the column can seek to it.
 *
 * @param name The column, by property name.
 * @param since The instant.
 * @param dialect The database being read.
 * @returns The condition.
 */
export function changedAfter<Row>(
  name: string,
  since: Date,
  dialect: Dialect,
): WhereArg<Row> {
  const on = (condition: Record<string, unknown>): WhereInput<Row> =>
    ({ [name]: condition }) as WhereInput<Row>;
  if (dialect !== "sqlite") return on({ gt: since });
  const { clock, dayStart } = dateTexts(since);
  const text = (value: string): Expression => cast(val(value), "text");
  return and<Row>(
    on({ gte: text(clock) }),
    or<Row>(on({ gt: text(since.toISOString()) }), on({ lt: text(dayStart) })),
  );
}
