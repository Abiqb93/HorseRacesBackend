/**
 * The official rating each run carried, added to the runs a route returns.
 *
 * (29 November 2026, on Abashiri's profile: "OR is wrong ... Fix this and the
 * entire root cause".) APIData_Table2 has no official rating for British and
 * Irish races, so a page that wanted one fell back to a Timeform figure: her
 * OR column read 129, 118 and 107, Timeform's pre-race adjusted rating.
 * Timeform's own mark for the run, handicapMark, is kept in timeform_symbols
 * as officialRating (17 November 2026: "We should hold OR in our timeform
 * db"). It goes on each run as `timeformOR`.
 *
 * Read in a second query rather than joined, so a failure here leaves the runs
 * as they were.
 */

const CHUNK = 500;

const dayOf = (d) => {
  if (!d) return "";
  if (d instanceof Date) return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
};

export const runKey = (name, date) => `${String(name || "").trim().toUpperCase()}|${dayOf(date)}`;

export async function attachTimeformOR(rows, { runQuery }) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const names = [...new Set(rows.map((r) => String(r?.horseName || "").trim()).filter(Boolean))];
  const days = [...new Set(rows.map((r) => dayOf(r?.meetingDate)).filter(Boolean))];
  if (!names.length || !days.length) return rows;

  const marks = new Map();
  for (let i = 0; i < names.length; i += CHUNK) {
    const chunk = names.slice(i, i + CHUNK);
    const got = await runQuery(
      `SELECT horseName, DATE_FORMAT(meetingDate, '%Y-%m-%d') AS day, officialRating
         FROM timeform_symbols
        WHERE horseName IN (${chunk.map(() => "?").join(", ")})
          AND meetingDate IN (${days.map(() => "?").join(", ")})
          AND officialRating IS NOT NULL AND officialRating > 0`,
      // the table keeps each run's day at midnight (timeform_symbols.py), so
      // the exact value finds it on the primary key (horseName, meetingDate)
      [...chunk, ...days.map((d) => `${d} 00:00:00`)],
    );
    for (const r of got || []) marks.set(runKey(r.horseName, r.day), Number(r.officialRating));
  }
  for (const r of rows) {
    const mark = marks.get(runKey(r?.horseName, r?.meetingDate));
    r.timeformOR = Number.isFinite(mark) ? mark : null;
  }
  return rows;
}
