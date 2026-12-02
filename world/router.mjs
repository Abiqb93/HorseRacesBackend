/**
 * /api/world: Australian, New Zealand and Hong Kong racing captured from form.tab.com.au and hkjc.com
 * through parse.bot (daily-horse-scraper scrapper_pipeline/world/run_world.py, the world_* tables).
 * Read-only.
 *
 *   GET /races?date=YYYY-MM-DD[&country=AUS|NZD|HGK]   every race that day with its runners and placings
 *   GET /entries?from=&to=&horses=key,key               runners entered for these horses (horse_key: lower case, no suffix)
 *   GET /horse?name=                                    every run held for one horse, newest first
 *   GET /coverage?from=&to=                             per day and country: meetings, races, resulted, fields,
 *                                                       HKJC's own meeting list, meetings listed without a card, the last runs
 *
 * The source gives the first four placings only (no margins, times or full order), and no owners.
 */
import express from "express";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COUNTRIES = new Set(["AUS", "NZD", "HGK"]);
const asDay = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10));
const asTime = (v) => (v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : v ?? null);
const num = (v) => (v == null ? null : Number(v));
export const horseKey = (s) =>
  String(s ?? "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function parseJson(s, fallback) {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

export function createRouter({ db }) {
  const q = (sql, params = []) => new Promise((ok, no) => db.query(sql, params, (e, r) => (e ? no(e) : ok(r))));
  const router = express.Router();
  const wrap = (fn) => (req, res) =>
    Promise.resolve(fn(req, res)).catch((e) => {
      if (e?.code === "ER_NO_SUCH_TABLE") return res.json({ data: [], note: "The world racing feed has not run yet." });
      console.error("world:", req.path, e.message);
      res.status(500).json({ error: "Server error" });
    });

  router.get("/races", wrap(async (req, res) => {
    const date = String(req.query.date ?? "");
    const country = req.query.country ? String(req.query.country).toUpperCase() : null;
    if (!DAY.test(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    if (country && !COUNTRIES.has(country)) return res.status(400).json({ error: "country must be AUS, NZD or HGK" });
    const races = await q(
      `SELECT r.*, m.country, m.location, m.meeting_name, m.track_condition, m.weather, m.rail
       FROM world_races r JOIN world_meetings m ON m.meeting_date = r.meeting_date AND m.venue_code = r.venue_code
       WHERE r.meeting_date = ? ${country ? "AND m.country = ?" : ""} ORDER BY m.country, m.meeting_name, r.race_number`,
      country ? [date, country] : [date]
    );
    const runners = await q("SELECT * FROM world_runners WHERE meeting_date = ? ORDER BY venue_code, race_number, finish_pos IS NULL, finish_pos, runner_number", [date]);
    const by = new Map();
    for (const r of runners) {
      const k = `${r.venue_code}|${r.race_number}`;
      if (!by.has(k)) by.set(k, []);
      by.get(k).push({
        number: r.runner_number, horse: r.horse_name, horse_key: r.horse_key, barrier: r.barrier, jockey: r.jockey, trainer: r.trainer,
        weight_kg: num(r.weight_kg), last5: r.last5, scratched: !!r.scratched, pos: r.finish_pos, tote_win: num(r.tote_win), status: r.betting_status,
      });
    }
    res.json({
      date,
      data: races.map((r) => ({
        date: asDay(r.meeting_date), venue_code: r.venue_code, course: r.meeting_name, country: r.country, location: r.location,
        race_no: r.race_number, title: r.race_name, class: r.class_conditions, metres: r.distance_m, off_utc: asTime(r.start_time),
        status: r.status, resulted: !!r.resulted, prize: r.prize_money, going: r.track_condition, weather: r.weather, rail: r.rail,
        placings: parseJson(r.placings, {}), scratched: parseJson(r.scratched, []), field_held: !!r.field_fetched_at,
        fetched_utc: asTime(r.fetched_at), runners: by.get(`${r.venue_code}|${r.race_number}`) ?? [],
      })),
    });
  }));

  router.get("/entries", wrap(async (req, res) => {
    const from = String(req.query.from ?? "");
    const to = String(req.query.to ?? "");
    if (!DAY.test(from) || !DAY.test(to)) return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
    const keys = [...new Set(String(req.query.horses ?? "").split(",").map(horseKey).filter(Boolean))].slice(0, 500);
    if (!keys.length) return res.json({ data: [] });
    const rows = await q(
      `SELECT w.*, m.meeting_name, m.country, r.race_name, r.class_conditions, r.distance_m, r.start_time, r.status AS race_status, r.resulted
       FROM world_runners w JOIN world_races r USING (meeting_date, venue_code, race_number)
       JOIN world_meetings m USING (meeting_date, venue_code)
       WHERE w.meeting_date BETWEEN ? AND ? AND w.horse_key IN (?) ORDER BY w.meeting_date, r.start_time`,
      [from, to, keys]
    );
    res.json({
      data: rows.map((r) => ({
        date: asDay(r.meeting_date), course: r.meeting_name, country: r.country, race_no: r.race_number, title: r.race_name, class: r.class_conditions,
        metres: r.distance_m, off_utc: asTime(r.start_time), horse: r.horse_name, horse_key: r.horse_key, number: r.runner_number, barrier: r.barrier,
        jockey: r.jockey, trainer: r.trainer, weight_kg: num(r.weight_kg), scratched: !!r.scratched, emergency: !!r.emergency, pos: r.finish_pos,
        resulted: !!r.resulted, fetched_utc: asTime(r.fetched_at),
      })),
    });
  }));

  router.get("/horse", wrap(async (req, res) => {
    const key = horseKey(req.query.name);
    if (!key) return res.status(400).json({ error: "name is required" });
    const rows = await q(
      `SELECT w.*, m.meeting_name, m.country, m.track_condition, r.race_name, r.class_conditions, r.distance_m, r.resulted
       FROM world_runners w JOIN world_races r USING (meeting_date, venue_code, race_number) JOIN world_meetings m USING (meeting_date, venue_code)
       WHERE w.horse_key = ? ORDER BY w.meeting_date DESC, w.race_number DESC LIMIT 500`,
      [key]
    );
    res.json({
      horse_key: key,
      data: rows.map((r) => ({
        date: asDay(r.meeting_date), course: r.meeting_name, country: r.country, race_no: r.race_number, title: r.race_name, class: r.class_conditions,
        metres: r.distance_m, going: r.track_condition, pos: r.finish_pos, resulted: !!r.resulted, scratched: !!r.scratched, barrier: r.barrier,
        jockey: r.jockey, trainer: r.trainer, weight_kg: num(r.weight_kg), tote_win: num(r.tote_win),
      })),
    });
  }));

  router.get("/coverage", wrap(async (req, res) => {
    const from = String(req.query.from ?? "");
    const to = String(req.query.to ?? "");
    if (!DAY.test(from) || !DAY.test(to)) return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
    const days = await q(
      `SELECT m.meeting_date AS d, m.country, COUNT(DISTINCT m.venue_code) AS meetings, GROUP_CONCAT(DISTINCT m.meeting_name ORDER BY m.meeting_name SEPARATOR '|') AS names,
              COUNT(r.race_number) AS races, COALESCE(SUM(r.resulted), 0) AS resulted, COALESCE(SUM(r.field_fetched_at IS NOT NULL), 0) AS fields
       FROM world_meetings m LEFT JOIN world_races r ON r.meeting_date = m.meeting_date AND r.venue_code = m.venue_code
       WHERE m.meeting_date BETWEEN ? AND ? GROUP BY m.meeting_date, m.country ORDER BY m.meeting_date, m.country`,
      [from, to]
    );
    const fixtures = await q("SELECT fixture_date, country, venue, source, races FROM world_fixtures WHERE fixture_date BETWEEN ? AND ? ORDER BY fixture_date", [from, to]);
    const runs = await q("SELECT started_at, finished_at, dates, calls, credits, credits_remaining, meetings, races, fields, runners, errors FROM world_runs ORDER BY id DESC LIMIT 30");
    res.json({
      from, to,
      days: days.map((r) => ({ date: asDay(r.d), country: r.country, meetings: num(r.meetings), names: String(r.names ?? "").split("|").filter(Boolean), races: num(r.races), resulted: num(r.resulted), fields: num(r.fields) })),
      fixtures: fixtures.map((f) => ({ date: asDay(f.fixture_date), country: f.country, venue: f.venue, source: f.source, races: f.races })),
      runs: runs.map((r) => ({ ...r, started_at: asTime(r.started_at), finished_at: asTime(r.finished_at) })),
    });
  }));

  return router;
}
