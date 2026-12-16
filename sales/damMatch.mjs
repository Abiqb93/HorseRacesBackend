/**
 * A dam's lots kept to the one mare, by Arion's foal list (16 December 2026:
 * "you need to match the dam very accurately").
 *
 * The lots table knows a dam only by her name: Aretha (IRE), the dam of
 * Virtuous Star, shares hers with mares in Australia, New Zealand, South
 * Africa and France, and their produce came through as his relations. Arion
 * lists each foal under its dam's name, country and year
 * (breeding/damFoals.mjs), so:
 *
 *   1. her mare is the Arion group holding the horse itself: by its name, or
 *      else by its sire and year of birth when one group alone has that foal;
 *   2. a lot is hers when one of her foals has the lot's sire and year of
 *      birth ("confirmed"), or its name where the lot is named;
 *   3. a lot one of the other mares' foals accounts for is theirs ("other");
 *   4. a lot sold or foaled before she was three is not hers ("other");
 *   5. anything else is "unconfirmed": Arion's list stops at thirty foals
 *      across every mare of the name, and a foal of the last two years may
 *      not be on it yet. Where her list is whole and the foal is older, a lot
 *      it does not hold is not hers ("other").
 *
 * The dam is matched on her name and country of origin (16 December 2026:
 * "should match on Dam (Country of Origin)"): a lot whose dam carries another
 * country is not hers, whatever else agrees, and only Arion's mare of her
 * country can be her. A lot carrying her name and country is hers unless
 * Arion puts it under another mare of that name and country.
 *
 * When Arion does not answer, or no group holds the horse, a lot without her
 * country on it is "unconfirmed" and the reason says why: never silently kept
 * as hers.
 */
import { foalKey } from "../breeding/damFoals.mjs";

const SOUTHERN = /^(magic millions|inglis|htba|nzb|new zealand bloodstock|cape|bloodstock south africa|bsa)/i;

/** A country of origin as the stud books write it: GBR and GB are both GB. */
const ALIAS = { GBR: "GB", UK: "GB", IRL: "IRE", FRA: "FR", DEU: "GER", GERMANY: "GER", ITA: "ITY", US: "USA", NZL: "NZ", ZAF: "SAF", SA: "SAF", AUSTRALIA: "AUS", JAP: "JPN", ARG: "ARG", BRA: "BRZ" };
export const countryKey = (c) => {
  const k = String(c ?? "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  return k ? ALIAS[k] ?? k : null;
};
/** "Aretha (NZ)" -> "NZ"; null where the name carries none. */
export const nameCountry = (name) => countryKey((String(name ?? "").match(/\(([A-Za-z]{2,4})\)\s*$/) ?? [])[1]);

/** The sire's name as a key: no country, accents or punctuation. */
export const sireKey = (raw) =>
  String(raw ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s*\([A-Za-z]{2,4}\)\s*$/, "")
    .replace(/['’`´.]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

/** The year a lot was foaled: the house's own where held, else from the kind of sale. */
export function lotFoalYear(lot) {
  if (Number(lot?.foaled) > 0) return Number(lot.foaled);
  const year = Number(lot?.year);
  if (!year) return null;
  const southern = SOUTHERN.test(String(lot?.sale ?? ""));
  if (lot?.type === "yearling") return year - (southern ? 2 : 1);
  if (southern) return null;
  if (lot?.type === "foal") return year;
  if (lot?.type === "2yo") return year - 2;
  return null;
}

const holds = (group, { name = null, sire = null, year = null }) =>
  group.foals.some((f) => {
    if (name && f.key && !f.unnamed && f.key === foalKey(name)) return !year || !f.year || f.year === year;
    return Boolean(sire && year && f.year === year && sireKey(f.sire) === sire);
  });

/** The Arion group that is the horse's dam, or null. */
export function herMare(groups, { horse = null, sire = null, foaled = null } = {}) {
  if (!Array.isArray(groups) || !groups.length) return null;
  const year = Number(String(foaled ?? "").slice(0, 4)) || null;
  if (horse) {
    const byName = groups.filter((g) => g.foals.some((f) => !f.unnamed && f.key === foalKey(horse) && (!year || !f.year || f.year === year)));
    if (byName.length === 1) return byName[0];
  }
  const s = sireKey(sire);
  if (s && year) {
    const bySire = groups.filter((g) => holds(g, { sire: s, year }));
    if (bySire.length === 1) return bySire[0];
  }
  return null;
}

/**
 * Each lot with `damMatch` ("confirmed" | "other" | "unconfirmed"), and her
 * mare as "Aretha (IRE) 2019". `view` is arionDamView's answer: { groups, capped }.
 */
export function matchLots(lots, view, { horse = null, sire = null, foaled = null, damCountry = null, thisYear = new Date().getUTCFullYear() } = {}) {
  const list = Array.isArray(lots) ? lots : [];
  const want = countryKey(damCountry);
  // her country against the country the lot's dam carries, where it carries one
  const byCountry = (l) => {
    const c = countryKey(l.damCountry) ?? nameCountry(l.dam);
    if (!want || !c) return null;
    return c === want ? "confirmed" : "other";
  };
  const fallback = (reason) => ({ mare: null, reason, lots: list.map((l) => ({ ...l, damMatch: byCountry(l) ?? "unconfirmed" })) });
  if (!view) return fallback("Arion did not answer, so lots without her country on them could not be checked against her foals");
  const groups = (view.groups ?? []).filter((g) => !want || countryKey(g.country) === want);
  const her = herMare(groups, { horse, sire, foaled });
  if (!her) {
    const label = want ? "a mare of this name and country" : "a mare of this name";
    return fallback(groups.length ? `Arion lists ${label} but none with this horse among her foals` : `Arion lists no ${label}`);
  }
  const others = (view.groups ?? []).filter((g) => g !== her);
  const out = list.map((l) => {
    const c = byCountry(l);
    if (c === "other") return { ...l, damMatch: "other" };
    const foal = { name: l.horse ?? null, sire: sireKey(l.sire), year: lotFoalYear(l) };
    if (holds(her, foal)) return { ...l, damMatch: "confirmed" };
    if (others.some((g) => holds(g, foal))) return { ...l, damMatch: "other" };
    if (c === "confirmed") return { ...l, damMatch: "confirmed" };
    // sold, or foaled, before she could have had a foal (a mare's first foal comes at three at the earliest)
    if (her.year && (Number(l.year) < her.year + 3 || (foal.year && foal.year < her.year + 3))) return { ...l, damMatch: "other" };
    // her whole list, and a foal old enough to be on it: not hers
    if (!view.capped && foal.year && foal.year <= thisYear - 2) return { ...l, damMatch: "other" };
    return { ...l, damMatch: "unconfirmed" };
  });
  return { mare: `${her.name}${her.country ? ` (${her.country})` : ""}${her.year ? ` ${her.year}` : ""}`, reason: null, capped: Boolean(view.capped), lots: out };
}

export default { countryKey, nameCountry, sireKey, lotFoalYear, herMare, matchLots };
