/**
 * runners_merged: one row a runner across the six entry tables, rebuilt in the
 * background by the cron in server.jsx (sameRunner.mjs says what one runner is).
 *
 * The source tables are read, never written. The table is built under a _next
 * name and swapped in, so a reader never sees it half built, and a build that
 * fails leaves the last good one in place.
 */
import { TABLES, mergeTables } from "./sameRunner.mjs";

export const TABLE = "runners_merged";
const BATCH = 500;

const q = (db, sql, params = []) =>
  new Promise((resolve, reject) =>
    db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))),
  );

const COLS = [
  ["runner", "VARCHAR(255) NOT NULL"],
  ["horse_key", "VARCHAR(120) NOT NULL"],
  ["course_key", "VARCHAR(60) NOT NULL"],
  ["day", "DATE NOT NULL"],
  ["horse", "VARCHAR(120)"],
  ["course", "VARCHAR(120)"],
  ["time", "VARCHAR(8)"],
  ["race", "VARCHAR(255)"],
  ["distance", "VARCHAR(40)"],
  ["jockey", "VARCHAR(120)"],
  ["trainer", "VARCHAR(120)"],
  ["owner", "VARCHAR(255)"],
  ["sire", "VARCHAR(120)"],
  ["dam", "VARCHAR(120)"],
  ["age", "VARCHAR(10)"],
  ["sex", "VARCHAR(10)"],
  ["weight", "VARCHAR(20)"],
  ["rating", "VARCHAR(20)"],
  ["cloth", "VARCHAR(10)"],
  ["status", "VARCHAR(120)"],
  ["url", "VARCHAR(512)"],
  ["lead_table", "VARCHAR(40)"],
  ["merged_from", "VARCHAR(200)"],
  ["records", "INT"],
  ["raw", "MEDIUMTEXT"],
];

const cut = (v, type) => {
  const n = Number((type.match(/VARCHAR\((\d+)\)/) || [])[1]);
  const s = v === null || v === undefined ? null : String(v);
  return n && s && s.length > n ? s.slice(0, n) : s;
};

/** Read the six tables; a table the database does not hold counts as empty. */
export async function readTables(db) {
  const rows = {};
  const missing = [];
  for (const t of TABLES) {
    try {
      rows[t] = await q(db, `SELECT * FROM \`${t}\``);
    } catch (err) {
      rows[t] = [];
      missing.push(`${t}: ${err.code || err.message}`);
    }
  }
  return { rows, missing };
}

/** Build the table. dryRun: merge and count, write nothing. */
export async function buildMergedRunners(db, { dryRun = false } = {}) {
  const started = Date.now();
  const { rows, missing } = await readTables(db);
  const { runners, counts } = mergeTables(rows);
  const result = { ...counts, missing, dryRun, builtAt: new Date().toISOString() };
  if (dryRun) return { ...result, ms: Date.now() - started };

  const next = `${TABLE}_next`;
  await q(db, `DROP TABLE IF EXISTS ${next}`);
  await q(db, `CREATE TABLE ${next} (
    ${COLS.map(([c, t]) => `\`${c}\` ${t}`).join(",\n    ")},
    PRIMARY KEY (runner),
    KEY day_idx (day),
    KEY horse_idx (horse_key, day)
  ) DEFAULT CHARSET=utf8mb4`);
  for (let i = 0; i < runners.length; i += BATCH) {
    const batch = runners.slice(i, i + BATCH);
    const values = batch.map((r) => COLS.map(([c, t]) => (c === "raw" ? JSON.stringify(r.raw || {}) : cut(r[c], t))));
    await q(db, `INSERT INTO ${next} (${COLS.map(([c]) => `\`${c}\``).join(",")}) VALUES ?`, [values]);
  }
  const [{ n }] = await q(db, `SELECT COUNT(*) AS n FROM ${next}`);
  if (n !== runners.length) throw new Error(`${next} holds ${n} rows of ${runners.length}; left unswapped`);
  // RENAME of both at once is atomic: readers see the old table or the new one.
  const [{ has }] = await q(db, `SELECT COUNT(*) AS has FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?`, [TABLE]);
  if (has) {
    await q(db, `DROP TABLE IF EXISTS ${TABLE}_old`);
    await q(db, `RENAME TABLE ${TABLE} TO ${TABLE}_old, ${next} TO ${TABLE}`);
    await q(db, `DROP TABLE ${TABLE}_old`);
  } else {
    await q(db, `RENAME TABLE ${next} TO ${TABLE}`);
  }
  return { ...result, written: n, ms: Date.now() - started };
}

const whereOf = ({ from, to, horseKeys } = {}) => {
  const where = [];
  const params = [];
  if (from) { where.push("day >= ?"); params.push(from); }
  if (to) { where.push("day <= ?"); params.push(to); }
  if (horseKeys?.length) { where.push("horse_key IN (?)"); params.push(horseKeys); }
  return { sql: where.length ? ` WHERE ${where.join(" AND ")}` : "", params };
};

/** Rows for the site, one a runner: from and to are days, horseKeys sameRunner keys. */
export async function readMergedRunners(db, opts = {}) {
  const w = whereOf(opts);
  const cols = COLS.filter(([c]) => c !== "raw" && c !== "day").map(([c]) => `\`${c}\``).join(",");
  return q(db, `SELECT ${cols}, DATE_FORMAT(day, '%Y-%m-%d') AS day FROM ${TABLE}${w.sql} ORDER BY day, time, course_key, horse_key`, w.params);
}

/**
 * The merged rows in the six tables' own shapes: { RacesAndEntries: [...], ... },
 * each row filed under the table that leads it, so a page that read the six
 * tables reads this instead and finds every runner once.
 */
export async function readMergedFeeds(db, opts = {}) {
  const w = whereOf(opts);
  const rows = await q(db, `SELECT lead_table, raw FROM ${TABLE}${w.sql}`, w.params);
  const tables = Object.fromEntries(TABLES.map((t) => [t, []]));
  for (const r of rows) {
    try { (tables[r.lead_table] ||= []).push(JSON.parse(r.raw)); } catch { /* a row that will not parse is left out */ }
  }
  return tables;
}
