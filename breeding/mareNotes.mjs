/**
 * Matings notes: a free note per mare per season, kept for the user to come
 * back to the next year (27 November 2026: "User wants to make a note that
 * they can refer to next year or lookup work already done").
 *
 * A note is keyed by the mare's name and foaling year rather than her row on
 * My Mares, so a note can be written for any mare whose profile is open, on
 * the user's list or not. Every save that changes a note keeps the text it
 * replaces in the history table, so a note written over by mistake can be
 * read back.
 *
 * The matings team shared one set of notes first (30 November 2026: "we want to
 * share all matings notes between Richard Brown, Katie Richards and Tom Biggs",
 * with Tom Wilson); every account shares it now (2 January 2027: "ensure any
 * notes, descriptions, pictures of mares are shared across all accounts"). A
 * note anyone saves is everyone's, and each note carries who saved it last.
 */
import { nameKey } from "../rom/books.mjs";

export const NOTES_TABLE = "mare_mating_notes";
export const HISTORY_TABLE = "mare_mating_note_history";
export const MAX_NOTE = 20000;
export const SEASON_MIN = 2000;
export const SEASON_MAX = 2100;

/** Users who share one set of notes, and the owner their notes are held under. */
export const NOTE_TEAMS = [{ owner: "team:matings", members: ["TomWilson", "richardbrown1", "KatieRichards", "TomBiggs"] }];

/**
 * The one set of notes every account reads and writes (2 January 2027: "ensure any notes, descriptions, pictures of
 * mares are shared across all accounts"). It is the matings team's set, so the team's notes carry on as they were.
 */
export const SHARED_OWNER = NOTE_TEAMS[0].owner;

/** Whose notes a user reads and writes: everyone's one set. */
export function notesOwner(userId) {
  return String(userId ?? "").trim() ? SHARED_OWNER : "";
}

export const CREATE_NOTES = `CREATE TABLE IF NOT EXISTS ${NOTES_TABLE} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  mare_key VARCHAR(191) NOT NULL,
  mare_name VARCHAR(191) NULL,
  season SMALLINT NOT NULL,
  body TEXT NULL,
  updated_by VARCHAR(64) NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_mare_note (user_id, mare_key, season),
  KEY idx_mare_note_user (user_id, mare_key)
)`;

export const CREATE_HISTORY = `CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  mare_key VARCHAR(191) NOT NULL,
  season SMALLINT NOT NULL,
  body TEXT NULL,
  replaced_by VARCHAR(64) NULL,
  replaced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  KEY idx_mare_note_hist (user_id, mare_key, season)
)`;

export async function ensureNotesSchema(run) {
  await run(CREATE_NOTES, []);
  await run(CREATE_HISTORY, []);
  // the first tables went out without who saved a note: add the columns where missing
  for (const [table, column] of [[NOTES_TABLE, "updated_by"], [HISTORY_TABLE, "replaced_by"]]) {
    const have = await run(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
      [table, column],
    );
    if (!have?.length) await run(`ALTER TABLE ${table} ADD COLUMN ${column} VARCHAR(64) NULL`, []);
  }
  // notes a team member saved on their own before the team shared them move to the team; a season the team already
  // holds keeps the team's note, and the member's own stays where it is rather than be lost
  // and since 2 January 2027 every account's own notes join the one shared set the same way
  await run(`UPDATE ${NOTES_TABLE} SET updated_by = COALESCE(updated_by, user_id) WHERE user_id <> ?`, [SHARED_OWNER]);
  await run(`UPDATE IGNORE ${NOTES_TABLE} SET user_id = ? WHERE user_id <> ?`, [SHARED_OWNER, SHARED_OWNER]);
  await run(`UPDATE ${HISTORY_TABLE} SET replaced_by = COALESCE(replaced_by, user_id), user_id = ? WHERE user_id <> ?`, [SHARED_OWNER, SHARED_OWNER]);
}

/** The key a mare's notes are held under: her name without its country, and her foaling year where known. */
export function mareKey(name, year = null) {
  const k = nameKey(name ?? "");
  if (!k) return null;
  const y = Number(year);
  return Number.isInteger(y) && y > 1900 && y < 2100 ? `${k}|${y}` : k;
}

/** A season to file a note under, or null. */
export function seasonOf(v) {
  const s = Number(v);
  return Number.isInteger(s) && s >= SEASON_MIN && s <= SEASON_MAX ? s : null;
}

/** A save request read and checked: throws with the reason a request is refused. */
export function readSave(body = {}) {
  const key = mareKey(body.mare, body.year);
  if (!key) throw new Error("mare is required");
  const season = seasonOf(body.season);
  if (!season) throw new Error(`season must be a year from ${SEASON_MIN} to ${SEASON_MAX}`);
  const text = typeof body.body === "string" ? body.body.replace(/\r\n/g, "\n") : "";
  if (text.length > MAX_NOTE) throw new Error(`a note is ${MAX_NOTE.toLocaleString("en-GB")} characters at most`);
  return { key, name: String(body.mare).trim().slice(0, 191), season, body: text };
}

/** A row as the page reads it. */
export const noteOut = (row) => ({
  season: Number(row.season),
  body: row.body ?? "",
  updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  updatedBy: row.updated_by_name || row.updated_by || null,
});

const SELECT_NOTES = `SELECT n.season, n.body, n.updated_at, n.updated_by, u.name AS updated_by_name
  FROM ${NOTES_TABLE} n LEFT JOIN UserAccounts u ON u.user_id = n.updated_by`;

/** Every season's note for one mare, newest season first. */
export async function listNotes(run, userId, key) {
  const owner = notesOwner(userId);
  const rows = (await run(`${SELECT_NOTES} WHERE n.user_id = ? AND n.mare_key = ? ORDER BY n.season DESC`, [owner, key])) ?? [];
  // a note filed under her name alone (an import that had no year for her) shows on her page too; her own
  // name-and-year note wins a season both hold
  const bare = String(key).split("|")[0];
  if (bare === key) return rows.map(noteOut);
  const loose = (await run(`${SELECT_NOTES} WHERE n.user_id = ? AND n.mare_key = ? ORDER BY n.season DESC`, [owner, bare])) ?? [];
  const held = new Set(rows.map((r) => Number(r.season)));
  return [...rows, ...loose.filter((r) => !held.has(Number(r.season)))].sort((a, b) => b.season - a.season).map(noteOut);
}

/**
 * Save one season's note. The text it replaces goes to the history first, when it differs. An empty note is kept as an
 * empty row rather than deleted, so its history still hangs off a season.
 */
export async function saveNote(run, userId, { key, name, season, body, by = null }) {
  const owner = notesOwner(userId);
  const who = by || String(userId ?? "");
  const prev = await run(`SELECT body, updated_by FROM ${NOTES_TABLE} WHERE user_id = ? AND mare_key = ? AND season = ?`, [owner, key, season]);
  const old = prev?.[0]?.body ?? null;
  if (old !== null && old !== body && old.trim() !== "") {
    await run(`INSERT INTO ${HISTORY_TABLE} (user_id, mare_key, season, body, replaced_by) VALUES (?, ?, ?, ?, ?)`, [owner, key, season, old, prev[0].updated_by ?? null]);
  }
  await run(
    `INSERT INTO ${NOTES_TABLE} (user_id, mare_key, mare_name, season, body, updated_by) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE body = VALUES(body), mare_name = VALUES(mare_name), updated_by = VALUES(updated_by)`,
    [owner, key, name, season, body, who],
  );
  const rows = await run(`${SELECT_NOTES} WHERE n.user_id = ? AND n.mare_key = ? AND n.season = ?`, [owner, key, season]);
  return rows?.[0] ? noteOut(rows[0]) : { season, body, updatedAt: null, updatedBy: who };
}
