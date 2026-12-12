/**
 * Who owns a horse now, decided per horse rather than per name.
 *
 * The owner lists on the Tracker, the Dashboard and My Owners keep a horse
 * while the latest run that names an owner still names this one. That latest
 * run used to be found by name, and a name is not a horse: about one name in
 * forty in APIData_Table2 belongs to more than one animal. A namesake's run,
 * newer and for someone else, took a horse off its owner's list; a namesake's
 * run for the owner put a horse on it. King's Gambit (foaled 2021, Wathnan
 * Racing) and Kings Gambit (foaled 2004, Mrs Fitri Hay) are one such pair
 * (12 December 2026: "This has King's Gambit with the wrong connections").
 *
 * The query below returns each horse's latest owner-bearing run, one per
 * horseName and horseCode, and `namesStillOwnedBy` keeps a name when any horse
 * of that name is the owner's on its own latest run.
 */

/** The latest owner-bearing run of each horse among `count` names. */
export function latestOwnerRunsSql(count) {
  const placeholders = Array.from({ length: count }, () => "?").join(", ");
  return `
      SELECT a.horseName, a.horseCode, a.ownerFullName
      FROM APIData_Table2 a
      JOIN (
        SELECT horseName, horseCode, MAX(meetingDate) AS latestDate
        FROM APIData_Table2
        WHERE horseName IN (${placeholders})
          AND COALESCE(TRIM(ownerFullName), '') <> ''
        GROUP BY horseName, horseCode
      ) latest
        ON latest.horseName = a.horseName
       AND latest.horseCode <=> a.horseCode
       AND latest.latestDate = a.meetingDate
      WHERE COALESCE(TRIM(a.ownerFullName), '') <> ''
    `;
}

const same = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();

/**
 * Of `names`, those with a horse whose latest owner-bearing run names `owner`.
 * `rows` are what `latestOwnerRunsSql` returned: one or more per horse, more
 * when it ran twice on its latest day. The caller's spelling and order stand.
 */
export function namesStillOwnedBy(rows, owner, names) {
  const kept = new Set();
  for (const r of rows || []) {
    if (same(r.ownerFullName, owner)) kept.add(String(r.horseName || "").trim().toUpperCase());
  }
  return (names || []).filter((n) => kept.has(String(n || "").trim().toUpperCase()));
}
