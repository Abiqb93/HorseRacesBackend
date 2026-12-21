/**
 * One record a runner, built in the database rather than on each page load
 * (21 December 2026: "Morrophore should not show up twice. if it is the same
 * horse, then the records in the site need to be merged."; "run it in the
 * background to merge data in the database layer, not front end / page loads").
 *
 * The same horse in the same race comes off up to six tables, each in its own
 * case, its own column names and its own blanks. A runner is its horse, its
 * race day and its course. The time is not part of it: France's table keeps
 * French time, an hour ahead of Britain's. A horse runs once a day at a
 * course. Where a record holds no course, its time stands in.
 *
 * The keys match src/utils/sameRunner.js on the site, so a page and this table
 * agree on what one runner is.
 */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");

/** "2026-12-21", "21/12/2026", "Monday 21  December 2026", a Date -> "2026-12-21", else "". */
export function dayOf(raw) {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? "" : raw.toISOString().slice(0, 10);
  const s = String(raw ?? "").trim();
  if (!s) return "";
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = s.match(/(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\s+(\d{4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(m[1])}`;
  return "";
}

/** "MORROPHORE (FR)" and "Morrophore" are one name. */
export const horseKey = (name) =>
  String(name ?? "").toUpperCase().replace(/\([^)]*\)/g, " ").replace(/[^A-Z0-9]+/g, " ").trim();

// Words that only dress a course's name, and the names one course goes by
// (21 December 2026 check of all six tables: "HIPPODROME MARSEILLE PONT DE
// VIVAUX" against "MARSEILLE" on 83 runners, "TESTE DE BUCH" against "LA TESTE
// DE BUCH" on 46).
const DRESS = new Set(["hippodrome", "racecourse", "la", "le", "les", "l", "de", "du", "des", "d", "the"]);
const ALIAS = { st: "saint", parislongchamp: "longchamp", ste: "sainte" };

/** "Wolverhampton (AW)" -> "wolverhampton"; "HIPPODROME MARSEILLE PONT DE VIVAUX" -> "marseille"; "St Cloud" -> "saint cloud". */
export const courseKey = (course) => {
  const words = String(course ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z]+/g, " ").trim().split(" ")
    .filter((w) => w && !DRESS.has(w))
    .map((w) => ALIAS[w] || w);
  if (!words.length) return "";
  return words[0] === "saint" || words[0] === "sainte" ? words.slice(0, 2).join(" ") : words[0];
};

/** "7.30pm", "7.30 pm", "19:30" -> "19:30", else "". */
export const timeOf = (raw) => {
  const s = String(raw ?? "").trim().toLowerCase();
  const m = s.match(/^(\d{1,2})[.:](\d{2})\s*(am|pm)?/);
  if (!m) return "";
  let h = Number(m[1]);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return `${pad(h)}:${m[2]}`;
};

/** The tables, in the order the lead record is taken from: the furthest stage of a race first. */
export const TABLES = ["RacesAndEntries", "FranceRaceRecords", "IrelandRaceRecords", "ClosingEntries", "DeclarationsTracking", "EntriesTracking"];

const blank = (v) => v === null || v === undefined || String(v).trim() === "" || String(v).trim() === "-" || String(v).trim() === "--";
const pick = (r, keys) => {
  for (const k of keys) if (!blank(r?.[k])) return String(r[k]).trim();
  return "";
};
// A rider column that says the horse is out names no rider.
const NOT_A_RIDER = /^(scratched|withdrawn|non[- ]?runner|nr|tbc|tba)$/i;

/** Each table's columns, read into one shape. */
const FIELDS = {
  horse: ["Horse", "Horse Name", "horseName", "horse"],
  day: ["FixtureDate", "Date", "date", "meetingDate"],
  course: ["FixtureTrack", "Racecourse", "Track", "track", "Course", "course"],
  time: ["RaceTime", "Start", "Race Time", "time", "Time"],
  race: ["RaceTitle", "Race", "Race Title", "title"],
  distance: ["Distance", "distance"],
  jockey: ["Rider", "Jockey", "jockey"],
  trainer: ["Trainer", "trainer"],
  owner: ["Owner", "owner"],
  age: ["Age", "age"],
  sex: ["Sex", "sex"],
  weight: ["Weight", "weight"],
  rating: ["Rating", "rating"],
  cloth: ["No.", "N°", "No"],
  status: ["Status", "status"],
  url: ["RaceURL", "Race URL", "url", "URL"],
};

/** One table's row in one shape, or null when it names no horse or no day. */
export function normalise(table, r) {
  const o = { table };
  for (const [k, keys] of Object.entries(FIELDS)) o[k] = pick(r, keys);
  if (NOT_A_RIDER.test(o.jockey)) o.jockey = "";
  // France gives "SIRE / DAM" in one column.
  const sd = pick(r, ["Sire/Dam"]);
  o.sire = pick(r, ["Sire", "sire"]) || (sd.includes("/") ? sd.split("/")[0].trim() : "");
  o.dam = pick(r, ["Dam", "dam"]) || (sd.includes("/") ? sd.split("/").slice(1).join("/").trim() : "");
  o.day = dayOf(r?.FixtureDate ?? r?.Date ?? r?.date ?? r?.meetingDate);
  o.time = timeOf(o.time) || "";
  o.cloth = o.cloth.replace(/\.0+$/, "");
  o.horseKey = horseKey(o.horse);
  o.courseKey = courseKey(o.course);
  if (!o.horseKey || !o.day) return null;
  o.runner = `${o.horseKey}|${o.day}|${o.courseKey || o.time}`;
  Object.defineProperty(o, "src", { value: r, enumerable: false });
  return o;
}

export const COLUMNS = ["horse", "day", "course", "time", "race", "distance", "jockey", "trainer", "owner", "sire", "dam", "age", "sex", "weight", "rating", "cloth", "status", "url"];

/**
 * Merge records of one runner: the lead is the record of the first table in
 * TABLES order (ties: the fullest), and a blank in it takes the next record's
 * value. merged_from lists every table the runner came off, records counts them.
 */
export function mergeRunners(records) {
  const order = (t) => { const i = TABLES.indexOf(t); return i < 0 ? TABLES.length : i; };
  const full = (r) => COLUMNS.filter((c) => !blank(r[c])).length;
  const groups = new Map();
  for (const r of records) {
    if (!r) continue;
    if (!groups.has(r.runner)) groups.set(r.runner, []);
    groups.get(r.runner).push(r);
  }
  const out = [];
  for (const [runner, list] of groups) {
    list.sort((a, b) => order(a.table) - order(b.table) || full(b) - full(a));
    const m = { runner, horse_key: list[0].horseKey, course_key: list[0].courseKey };
    for (const c of COLUMNS) m[c] = (list.find((r) => !blank(r[c])) || {})[c] || "";
    m.lead_table = list[0].table;
    m.merged_from = [...new Set(list.map((r) => r.table))].join(",");
    m.records = list.length;
    // The lead table's own row, a blank in it filled from the others' rows by
    // the same column name, so a page reads it as it reads that table.
    const raw = { ...(list[0].src || {}) };
    for (const r of list.slice(1)) for (const [k, v] of Object.entries(r.src || {})) if (blank(raw[k]) && !blank(v)) raw[k] = v;
    if (list.length > 1) raw.mergedFrom = m.merged_from.split(",");
    Object.defineProperty(m, "raw", { value: raw, enumerable: false });
    out.push(m);
  }
  return out;
}

/** rows: { table: [row, ...] } -> { runners, counts }. */
export function mergeTables(rows) {
  const counts = { tables: {}, rowsIn: 0, noHorseOrDay: 0 };
  const records = [];
  for (const t of Object.keys(rows)) {
    const list = rows[t] || [];
    let kept = 0;
    for (const r of list) {
      const n = normalise(t, r);
      if (n) { records.push(n); kept++; } else counts.noHorseOrDay++;
    }
    counts.tables[t] = { rows: list.length, kept };
    counts.rowsIn += list.length;
  }
  const runners = mergeRunners(records);
  counts.records = records.length;
  counts.runners = runners.length;
  counts.mergedRunners = runners.filter((r) => r.records > 1).length;
  counts.acrossTables = runners.filter((r) => r.merged_from.includes(",")).length;
  counts.recordsFolded = records.length - runners.length;
  return { runners, counts };
}
