/**
 * Our Breeders (3 December 2026: "When we have a result on a horse from one of our stallions we want to look up the
 * breeder from Equibase and ensure we database it"; "If a horse wins by our stallions we should automatically create an
 * Action in the Action List to contact the breeder"; "Maintain a list called 'Our Breeders'").
 *
 * A run comes from the US results (Equibase's charts, through the racing² US results database). Its breeder makes or
 * finds a client (segment breeder, tag "Our Breeders"), the horse is kept against that breeder, and a winner gets one
 * action to contact the breeder, keyed on the race so a rerun never adds a second.
 */
export const OUR_BREEDERS = "Our Breeders";
/** Owners of horses by our stallions (4 December 2026: "In CRM maintain a list of Owners that have own horses bred to Winchell stallions"). */
export const OUR_OWNERS = "Our Owners";

const clean = (v, n) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, n) : null;
};

/** One run from the results, checked: { horse, stallion, breeder, race_date, track, race_number, finish, ... } or null. */
export function cleanRun(r) {
  if (!r || typeof r !== "object") return null;
  const horse = clean(r.horse, 120);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.race_date ?? "")) ? r.race_date : null;
  const race = Number(r.race_number);
  if (!horse || !date || !Number.isInteger(race) || race < 1 || race > 40) return null;
  const num = (v, lo, hi) => (Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : null);
  return {
    horse, stallion: clean(r.stallion, 120), breeder: clean(r.breeder, 200), owner: clean(r.owner, 200), race_date: date, track: clean(r.track, 60),
    track_name: clean(r.track_name, 80), race_number: race, race_type: clean(r.race_type, 160), finish: num(r.finish, 1, 40),
    field_size: num(r.field_size, 1, 40), dam: clean(r.dam, 120), yob: num(r.yob, 1980, 2100), sex: clean(r.sex, 2),
    speed_figure: num(r.speed_figure, 0, 200), purse: num(r.purse, 0, 100_000_000),
  };
}

export const winKey = (r) => `win|${r.race_date}|${r.track ?? ""}|${r.race_number}|${r.horse.toLowerCase()}`.slice(0, 160);

export function winTitle(r) {
  const where = [r.track_name || r.track, r.race_number ? `race ${r.race_number}` : null].filter(Boolean).join(" ");
  return `Contact ${r.breeder ?? "the breeder"}: bred ${r.horse}${r.stallion ? ` (${r.stallion})` : ""}, won ${where} on ${r.race_date}`.slice(0, 200);
}

export function hasTag(tags, tag = OUR_BREEDERS) {
  return Array.isArray(tags) && tags.some((t) => String(t).toLowerCase() === tag.toLowerCase());
}

// One client, however a source spells the name (Winchell, 4 December 2026: "merge clients based on name matching"):
// case, punctuation, "&" or "and", a bracketed note, a legal suffix (LLC, Inc., Ltd., Corp., ...), a leading "The" and
// "Last, First" do not make a different client. "Alex G. Campbell, Jr. Thoroughbreds, LLC" = "Alex G Campbell Jr Thoroughbreds LLC".
const SUFFIX = /\b(llc|l l c|inc|incorporated|ltd|limited|lp|llp|corp|corporation|co|company|the)\b/g;
export function nameKey(name) {
  let n = String(name ?? "").toLowerCase().replace(/&/g, " and ").replace(/\([^)]*\)/g, " ");
  const comma = n.indexOf(",");
  if (comma > 0) {
    const [a, b] = [n.slice(0, comma), n.slice(comma + 1)];
    // "Stolich, Ron" is Ron Stolich; "Smith, Jr." and "Farm, LLC" are not a reversed name
    if (!/\b(llc|inc|ltd|lp|corp|co|jr|sr|ii|iii|iv|dvm|md)\b/.test(b) && a.trim().split(/\s+/).length === 1 && b.trim().split(/\s+/).length <= 2) n = `${b} ${a}`;
  }
  return n.replace(/[^a-z0-9 ]/g, " ").replace(SUFFIX, " ").split(/\s+/).filter(Boolean).join(" ");
}
