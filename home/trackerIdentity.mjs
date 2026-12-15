// A tracker record names the horse the user tracked, and its sire, dam,
// trainer, owner and silk are what was saved on the day. On 16 April 2026 a
// batch of Stuart's records saved the horse added just before each one:
// Duskaura (Twilight Son x Royal Seal, Tony Carroll) carried Defiantly's
// pedigree, trainer, owner and silk (15 December 2026: "dusk aura has the
// breeding for defiantly ... the name isn't matching to the pedigree").
//
// The fix is the horse's own runs. A horse id picks one horse out of a name,
// so the record's details are reset from that horse's rows and nothing else.

const keyNorm = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/\([A-Z]{2,3}\)/g, "")
    .replace(/[^A-Z0-9]/g, "");

const usableSilk = (c) => {
  const s = String(c ?? "").trim();
  return s && s !== "0" && s.toLowerCase() !== "null" ? s : "";
};

const dateMs = (r) => {
  const t = Date.parse(String(r?.meetingDate || "").slice(0, 10));
  return Number.isFinite(t) ? t : 0;
};

/**
 * The details a tracker record should hold, read off one horse's runs.
 *
 * Returns null when the runs are not that horse: none at all, more than one
 * horse id among them, or a name other than the record's. The pedigree comes
 * from any run that states it; trainer, owner, age, sex and colour from the
 * latest run; the silk from the newest run that has one.
 */
export function identityFromRuns(runs = [], recordName = "") {
  const rows = (Array.isArray(runs) ? runs : []).filter(Boolean);
  if (!rows.length) return null;
  const codes = new Set(rows.map((r) => String(r.horseCode ?? "").trim()).filter(Boolean));
  if (codes.size !== 1) return null;
  if (recordName && rows.some((r) => keyNorm(r.horseName) !== keyNorm(recordName))) return null;

  const newest = [...rows].sort((a, b) => dateMs(b) - dateMs(a));
  const latest = newest[0];
  const first = (field) => newest.find((r) => String(r?.[field] ?? "").trim())?.[field] ?? null;
  return {
    horseCode: [...codes][0],
    sireName: first("sireName"),
    damName: first("damName"),
    trainerFullName: latest.trainerFullName || first("trainerFullName"),
    ownerFullName: latest.ownerFullName || first("ownerFullName"),
    horseAge: latest.horseAge != null && latest.horseAge !== "" ? String(latest.horseAge) : null,
    horseGender: latest.horseGender || first("horseGender"),
    horseColour: latest.horseColour || first("horseColour"),
    silkCode: newest.map((r) => usableSilk(r.silkCode)).find(Boolean) || null,
    lastRun: String(latest.meetingDate || "").slice(0, 10) || null,
  };
}

export const IDENTITY_FIELDS = [
  "sireName", "damName", "trainerFullName", "ownerFullName",
  "horseAge", "horseGender", "horseColour", "silkCode",
];

/** What would change on each row: { id, field, from, to } for every field that differs. */
export function identityChanges(records = [], identity = {}) {
  const out = [];
  for (const rec of records) {
    for (const field of IDENTITY_FIELDS) {
      const to = identity[field] ?? null;
      if (to === null) continue;
      const from = rec[field] ?? null;
      if (String(from ?? "") !== String(to)) out.push({ id: rec.id, field, from, to });
    }
  }
  return out;
}
