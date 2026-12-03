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

  /* --------------------------------------------- racing.com (rc_* tables, run_racingcom.py) */

  const speedOf = (s) =>
    s
      ? {
          barrier_drawn: s.barrier_speed, finish_time_s: num(s.finish_time_s), behind_s: num(s.time_behind_winner_s), distance_run_m: num(s.distance_run_m),
          last_600m_s: num(s.last_600m_s), last_200m_s: num(s.last_200m_s), early_ms: num(s.early_speed_ms), mid_ms: num(s.mid_speed_ms), late_ms: num(s.late_speed_ms),
          peak_ms: num(s.peak_speed_ms), peak_at: s.peak_speed_location, avg_ms: num(s.avg_speed_ms), from_rail_m: num(s.distance_from_rail_m),
        }
      : null;
  const runnerOf = (u, s, full = false) => ({
    runner_id: u.runner_id, horse_id: u.horse_id, horse: u.horse_name, horse_key: u.horse_key, country: u.horse_country, number: u.saddle_number,
    barrier: u.barrier, pos: u.finish_position, finish: u.finish, scratched: !!u.scratched, margin: u.margin, margin_l: num(u.margin_l),
    weight_kg: num(u.weight_kg), claim_kg: num(u.claim_kg), sp: num(u.starting_price), prize: u.prize_money, bonus: u.bonus_money,
    pos_800m: u.pos_800m, pos_400m: u.pos_400m, jockey: u.jockey_name, jockey_id: u.jockey_id, trainer: u.trainer_name, trainer_id: u.trainer_id,
    comment: u.comment, stewards: u.stewards_comment, speed: speedOf(s),
    ...(full && s ? { sectionals: parseJson(s.sectionals, []), splits: parseJson(s.splits, []) } : {}),
  });
  const raceOf = (r) => ({
    race_id: r.race_id, meet_id: r.meet_id, date: asDay(r.meeting_date), venue: r.venue, course: r.venue_name, state: r.state, race_no: r.race_number,
    title: r.race_name, status: r.race_status, off_utc: asTime(r.start_time_utc), class: r.race_class, metres: r.distance_m, conditions: r.conditions,
    going: [r.track_condition, r.track_rating].filter(Boolean).join(" ") || null, prize: r.total_prize_money, prize_by_place: parseJson(r.prize_by_position, []),
    winning_time: r.winning_time, time_vs_standard: r.time_vs_standard, timing_source: r.timing_source, url: r.race_url,
    result_held: !!r.results_fetched_at, speed_held: !!r.timing_complete, fetched_utc: asTime(r.results_fetched_at ?? r.fetched_at),
  });

  router.get("/au/races", wrap(async (req, res) => {
    const date = String(req.query.date ?? "");
    if (!DAY.test(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    const trials = req.query.trials === "1";
    const races = await q(
      `SELECT r.*, m.venue_name, m.state FROM rc_races r JOIN rc_meetings m USING (meet_id)
       WHERE r.meeting_date = ? ${trials ? "" : "AND m.is_trial = 0 AND m.is_jumpout = 0"} ORDER BY m.state, m.venue_name, r.race_number`,
      [date]
    );
    const ids = races.map((r) => r.race_id);
    const runners = ids.length ? await q("SELECT * FROM rc_runners WHERE race_id IN (?) ORDER BY race_id, scratched, finish_position IS NULL, finish_position, saddle_number", [ids]) : [];
    const speed = ids.length ? await q("SELECT * FROM rc_speed WHERE race_id IN (?)", [ids]) : [];
    const sp = new Map(speed.map((s) => [`${s.race_id}|${s.runner_id}`, s]));
    const by = new Map();
    for (const u of runners) {
      if (!by.has(u.race_id)) by.set(u.race_id, []);
      by.get(u.race_id).push(runnerOf(u, sp.get(`${u.race_id}|${u.runner_id}`)));
    }
    res.json({ date, source: "racing.com", data: races.map((r) => ({ ...raceOf(r), runners: by.get(r.race_id) ?? [] })) });
  }));

  router.get("/au/race/:raceId", wrap(async (req, res) => {
    const id = String(req.params.raceId);
    if (!/^\d{1,16}$/.test(id)) return res.status(400).json({ error: "race id must be racing.com's number" });
    const [r] = await q("SELECT r.*, m.venue_name, m.state FROM rc_races r JOIN rc_meetings m USING (meet_id) WHERE r.race_id = ?", [id]);
    if (!r) return res.status(404).json({ error: "Not held." });
    const runners = await q("SELECT * FROM rc_runners WHERE race_id = ? ORDER BY scratched, finish_position IS NULL, finish_position, saddle_number", [id]);
    const speed = await q("SELECT * FROM rc_speed WHERE race_id = ?", [id]);
    const sp = new Map(speed.map((s) => [s.runner_id, s]));
    res.json({ ...raceOf(r), field_sectionals: parseJson(r.field_sectionals, []), runners: runners.map((u) => runnerOf(u, sp.get(u.runner_id), true)) });
  }));

  router.get("/au/horse", wrap(async (req, res) => {
    const id = req.query.horse_id ? String(req.query.horse_id) : null;
    const key = id ? null : horseKey(req.query.name);
    if (!id && !key) return res.status(400).json({ error: "name or horse_id is required" });
    if (id && !/^\d{1,16}$/.test(id)) return res.status(400).json({ error: "horse_id must be racing.com's number" });
    const rows = await q(
      `SELECT u.*, r.*, m.venue_name, m.state, s.barrier_speed, s.finish_time_s, s.time_behind_winner_s, s.distance_run_m, s.last_600m_s, s.last_200m_s,
              s.early_speed_ms, s.mid_speed_ms, s.late_speed_ms, s.peak_speed_ms, s.peak_speed_location, s.avg_speed_ms, s.distance_from_rail_m
       FROM rc_runners u JOIN rc_races r USING (race_id) JOIN rc_meetings m USING (meet_id) LEFT JOIN rc_speed s USING (race_id, runner_id)
       WHERE ${id ? "u.horse_id = ?" : "u.horse_key = ?"} ORDER BY r.meeting_date DESC, r.race_number DESC LIMIT 500`,
      [id ?? key]
    );
    res.json({
      horse_id: id ?? rows[0]?.horse_id ?? null, horse_key: key ?? rows[0]?.horse_key ?? null,
      data: rows.map((x) => ({ ...raceOf(x), ...runnerOf(x, x.finish_time_s != null || x.last_600m_s != null ? x : null) })),
    });
  }));

  router.get("/au/coverage", wrap(async (req, res) => {
    const from = String(req.query.from ?? "");
    const to = String(req.query.to ?? "");
    if (!DAY.test(from) || !DAY.test(to)) return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
    const days = await q(
      `SELECT r.meeting_date AS d, COUNT(DISTINCT CASE WHEN m.is_trial = 0 AND m.is_jumpout = 0 THEN m.meet_id END) AS meetings,
              COUNT(DISTINCT CASE WHEN m.is_trial = 1 OR m.is_jumpout = 1 THEN m.meet_id END) AS trial_meetings,
              SUM(m.is_trial = 0 AND m.is_jumpout = 0) AS races, SUM(m.is_trial = 0 AND m.is_jumpout = 0 AND r.race_status = 'Paying') AS paying,
              SUM(m.is_trial = 0 AND m.is_jumpout = 0 AND r.race_status = 'Abandoned') AS abandoned,
              SUM(r.results_fetched_at IS NOT NULL) AS results, SUM(r.speed_fetched_at IS NOT NULL) AS speed_tried, SUM(r.timing_complete = 1) AS speed_held
       FROM rc_races r JOIN rc_meetings m USING (meet_id) WHERE r.meeting_date BETWEEN ? AND ? GROUP BY r.meeting_date ORDER BY r.meeting_date`,
      [from, to]
    );
    const [raw] = await q("SELECT COUNT(*) AS n, SUM(credits) AS credits FROM parsebot_raw WHERE source = 'racing.com'");
    res.json({
      from, to, source: "racing.com",
      days: days.map((d) => ({ date: asDay(d.d), meetings: num(d.meetings), trial_meetings: num(d.trial_meetings), races: num(d.races), paying: num(d.paying), abandoned: num(d.abandoned), results: num(d.results), speed_tried: num(d.speed_tried), speed_held: num(d.speed_held) })),
      raw: { answers: num(raw?.n), credits: num(raw?.credits) },
    });
  }));

  return router;
}
