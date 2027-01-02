/**
 * A mare's description, pictures and notes are everyone's (2 January 2027: "ensure any notes, descriptions, pictures of
 * mares are shared across all accounts"; Tom Biggs, the same day, on the Dash Grange mares: "I've got a description and
 * picture when I go on her page on my site, but they're not coming through for Richard").
 *
 * Each account keeps its own row for a mare on My Mares, so the same mare is a row per account. Rows are the same mare
 * when their names agree (name_key) and their foaling years agree, or one of them has no year. The description is
 * written to every such row and a row without one shows the latest written; the pictures are read off every such row
 * (profiles.mjs); the notes were already keyed by name and year (mareNotes.mjs).
 */

/** Whether two foaling years leave two rows of one name the same mare: equal, or either unknown. */
export function sameYear(a, b) {
  const x = Number(a) || null;
  const y = Number(b) || null;
  return x === null || y === null || x === y;
}

/** Every account's row for the mare on this row, the row itself first: [{ id, user_id }]. */
export async function siblingRows(run, mareId) {
  const me = (await run("SELECT id, user_id, name_key, foaling_year FROM my_mares WHERE id = ? LIMIT 1", [Number(mareId)]))?.[0];
  if (!me) return [];
  const rows = (await run("SELECT id, user_id, foaling_year FROM my_mares WHERE name_key = ?", [me.name_key])) ?? [];
  const same = rows.filter((r) => sameYear(r.foaling_year, me.foaling_year));
  return [{ id: Number(me.id), user_id: me.user_id }, ...same.filter((r) => Number(r.id) !== Number(me.id)).map((r) => ({ id: Number(r.id), user_id: r.user_id }))];
}

const blank = (s) => s === null || s === undefined || String(s).trim() === "";

/**
 * A list's mares with a description wherever another account has written one for the same mare: the newest row
 * written wins. `physicalShared` marks a description that came from another account's row.
 */
export async function fillDescriptions(run, mares) {
  const want = mares.filter((m) => blank(m.physical) && m.name_key);
  if (!want.length) return mares;
  const keys = [...new Set(want.map((m) => m.name_key))];
  const rows = (await run(
    `SELECT id, name_key, foaling_year, physical FROM my_mares WHERE name_key IN (${keys.map(() => "?").join(", ")}) AND physical IS NOT NULL AND physical <> '' ORDER BY id DESC`,
    keys,
  )) ?? [];
  for (const m of want) {
    const hit = rows.find((r) => r.name_key === m.name_key && Number(r.id) !== Number(m.id) && sameYear(r.foaling_year, m.foaling_year));
    if (hit) {
      m.physical = hit.physical;
      m.physicalShared = true;
    }
  }
  return mares;
}

/** Write a mare's description to every account's row for her, so each account reads the one description. */
export async function shareDescription(run, mareId, text) {
  const rows = await siblingRows(run, mareId);
  const others = rows.slice(1).map((r) => r.id);
  if (!others.length) return 0;
  const res = await run(`UPDATE my_mares SET physical = ? WHERE id IN (${others.map(() => "?").join(", ")})`, [text, ...others]);
  return res?.affectedRows ?? others.length;
}
