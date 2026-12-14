/**
 * The latest race in each generated report's data, for the Reports page.
 *
 * The page used to print today's date as "Last updated" whatever the data
 * held, and the black-type reports sat at 26 August while it said 14 December
 * (14 December 2026: "it says it's updated, but when you look at it, the last
 * run date's the date in August"). Now each report carries the latest race its
 * own rows name. A report with no race date in its rows gives the time its
 * table was last written instead, as `rebuilt`.
 *
 * Keyed by the report's route name (/api/reports/<name>).
 */

export const REPORT_DATES = {
  blacktype_fillies: { table: "report_blacktype_fillies", column: "Last_Run_Date" },
  blacktype_fillies_out_of_form: { table: "report_blacktype_fillies_out_of_form", column: "Last_Run_Date" },
  female_under80_damvalue: { table: "report_female_under80_damvalue", column: "CurrentRatingDate" },
  report_female_under90_damvalue_owners_filtered: {
    table: "report_female_under90_damvalue_owners_filtered",
    column: "CurrentRatingDate",
  },
  potential_stallions: { table: "report_potential_stallions", column: null },
  trainer_uplift: { table: "report_trainer_uplift_moves", column: "moveDate" },
  trainer_uplift_summary: { table: "report_trainer_uplift_summary", column: null },
};

const NAME = /^[A-Za-z0-9_]+$/;

/**
 * The latest date in a column that may hold a DATE, a DATETIME or text in
 * either day-first ("13-12-2026", as the black-type reports write it) or ISO
 * form. Table and column come from REPORT_DATES, never from a request.
 */
export function latestDateSql(table, column) {
  if (!NAME.test(table) || !NAME.test(column)) throw new Error(`bad report name: ${table}.${column}`);
  const c = `\`${column}\``;
  return `SELECT MAX(COALESCE(STR_TO_DATE(LEFT(${c}, 10), '%d-%m-%Y'), STR_TO_DATE(LEFT(${c}, 10), '%Y-%m-%d'))) AS d FROM \`${table}\``;
}

/** A DATE or string as YYYY-MM-DD, or null. */
export function isoDay(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

const query = (db, sql, params = []) =>
  new Promise((resolve) => db.query(sql, params, (err, rows) => resolve(err ? null : rows)));

/** { [name]: { race: "YYYY-MM-DD" | null, rebuilt: ISO time | null } } */
export async function latestRaceDates(db, reports = REPORT_DATES) {
  const names = Object.keys(reports);
  const tables = [...new Set(names.map((n) => reports[n].table))];
  const times = await query(
    db,
    "SELECT TABLE_NAME AS t, UPDATE_TIME AS u FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)",
    [tables],
  );
  const rebuiltBy = new Map((times || []).map((r) => [r.t, r.u ? new Date(r.u).toISOString() : null]));
  const out = {};
  await Promise.all(
    names.map(async (name) => {
      const { table, column } = reports[name];
      const rows = column ? await query(db, latestDateSql(table, column)) : null;
      out[name] = { race: isoDay(rows?.[0]?.d), rebuilt: rebuiltBy.get(table) || null };
    }),
  );
  return out;
}
