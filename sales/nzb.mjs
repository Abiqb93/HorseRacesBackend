/**
 * New Zealand Bloodstock's sales, each lot once and at the hammer.
 *
 * NZB's lots reach the lots table from three sources: the AUS/NZ workbook, BloodHorse and, for 2023 and 2024, Racing
 * Post's results. Each files Karaka under a name of its own, so matching on the sale's key or the company let copies
 * through (28 December 2026, on 2024's New Zealand yearlings read as 1,560 sold where 819 were: "Yes", fix the
 * double-counted yearlings). This is read over the rows on their way to a page. Nothing in the table is changed or deleted.
 *
 *   One row a lot. The workbook's row stands, as it names the book; what it lacks (sex, name, month) comes off the copy,
 *   and so does the sale where the horse was sold after the workbook was made.
 *   The workbook's 2015-2017 copies carry Inglis's sale names and call NZ$ prices AU$: they go where BloodHorse has the lot,
 *   and stand as NZB lots where it does not.
 *   The workbook holds NZB's prices under the hammer, at 0.9 of it to 2023 and 0.87 from 2024. They are put back to it:
 *   98 to 100% of the Karaka prices then land on a NZ$500 bid.
 *   The Ready to Run lots of 2023, typed horses in training, are two-year-olds.
 *
 * The rules are those of the site's sales record (scripts/bms/aus/sales-record.mjs in the site repository).
 */
import { convert } from "./fx.mjs";

const COPY = {
  "ING-PREMIER": ["BH-NZBPRE", "New Zealand Bloodstock Premier Yearling Sale"],
  "ING-SELECT": ["BH-NZBSEL", "New Zealand Bloodstock Select Yearling Sale"],
  "ING-FEST": ["BH-NZBFES", "New Zealand Bloodstock Festival Yearling Sale"],
};
const WORKBOOK = "aus-nz-master";
const KARAKA = /^(?:BH-NZB(?:KAR|PRE|SEL|FES|JA1|JA2)|NZB-B\d)$/;
const ONLINE = /^(?:BH-NZBFEO|NZB-ONLINE)$/;

/** What the workbook's NZB prices are of the hammer. */
export const nzFactor = (year) => (year >= 2024 ? 0.87 : 0.9);
/** A workbook row of NZB's 2015-2017 sales, under an Inglis name. Inglis's own rows come from Inglis. */
const isCopy = (l) => l.source === WORKBOOK && l.year <= 2017 && Boolean(COPY[l.sale_key]);
/** Whether a row is one of NZB's, whatever its source calls the sale. */
export const isNzb = (l) => l.region === "NZ" || isCopy(l);

/** The yearling sale a row belongs to across the sources: Karaka, the online sale, or null. 2015-2017 keep each sale apart, as each was lotted from 1. */
function saleOf(l) {
  const key = isCopy(l) ? COPY[l.sale_key][0] : l.sale_key;
  if (KARAKA.test(key) || (key === "K-MIX" && l.year === 2024 && l.sale_type === "yearling")) return l.year <= 2017 ? key : "karaka";
  if (ONLINE.test(key) || (key === "BH-NZBAPR" && l.year === 2022)) return "online";
  return null;
}
const lotKey = (l, sale) => `${sale}|${l.year}|${String(l.lot ?? "").trim()}`;
const farm = (v) => String(v ?? "").split(",")[0].replace(/\b(pty|ltd|limited|the|stud|studs|farm|farms|thoroughbreds?|bloodstock|co)\b\.?/gi, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const bare = (k) => String(k ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** One lot number of one sale in two sources: the same horse by its dam, else by its sire and vendor (a dam spelt two ways). */
const sameHorse = (a, b) =>
  (a.dam_key && bare(a.dam_key) === bare(b.dam_key)) ||
  (a.sire_key && bare(a.sire_key) === bare(b.sire_key) && (a.year <= 2017 || !a.dam_key || !b.dam_key || farm(a.vendor) === farm(b.vendor)));

const gbp = (price, l) => {
  const v = price > 0 ? convert(price, "NZD", "GBP", l.sale_month ?? String(l.year)) : null;
  return v ? Math.round(v) : null;
};

/** The rows with NZB's lots put right; every other row as it came. Rows changed are copies, so the caller's are untouched. */
export function cleanNzb(rows) {
  const at = new Map();
  for (const l of rows) {
    if (l.source !== WORKBOOK || !isNzb(l)) continue;
    const s = saleOf(l);
    if (s) at.set(lotKey(l, s), l);
  }
  // each workbook row's copies, and the copies' own rows
  const copies = new Map();
  const gone = new Set();
  for (const l of rows) {
    if (l.source === WORKBOOK || !isNzb(l)) continue;
    const s = saleOf(l);
    const w = s ? at.get(lotKey(l, s)) : null;
    if (!w || !sameHorse(w, l)) continue;
    (copies.get(w) ?? copies.set(w, []).get(w)).push(l);
  }
  const stand = new Map();
  for (const [w, ls] of copies) {
    // to 2017 BloodHorse's row stands, as the workbook's is under another house's name
    if (isCopy(w)) { gone.add(w); if (w.status === "sold" && ls[0].status !== "sold") stand.set(ls[0], sold(ls[0], w)); } else for (const l of ls) gone.add(l);
  }
  const out = [];
  for (const l of rows) {
    if (gone.has(l)) continue;
    if (stand.has(l)) out.push(stand.get(l));
    else if (l.source === WORKBOOK && isNzb(l)) out.push(workbookRow(l, copies.get(l) ?? []));
    else if (l.region === "NZ" && l.sale_key === "K-MIX" && l.sale_type === "hit" && l.year - l.foaling_year === 2) out.push({ ...l, sale_type: "2yo" });
    else out.push(l);
  }
  // a copy with no workbook row to give way to: Racing Post's row stands before BloodHorse's
  const post = new Map(out.filter((l) => l.source === "parsebot" && l.region === "NZ" && saleOf(l)).map((l) => [lotKey(l, saleOf(l)), l]));
  return out.filter((l) => {
    if (l.source !== "bloodhorse" || l.region !== "NZ" || !post.size) return true;
    const s = saleOf(l), p = s ? post.get(lotKey(l, s)) : null;
    return !(p && sameHorse(p, l));
  });
}

/** BloodHorse's row of a lot the workbook has sold: sold after the ring, at the workbook's price put to the hammer. */
function sold(l, w) {
  const price = w.price > 0 ? Math.round(Number(w.price) / nzFactor(w.year)) : null;
  return { ...l, status: price ? "sold" : "sold_private", price, bid: null, currency: "NZD", price_gbp: gbp(price, l), buyer: w.buyer ?? l.buyer };
}

/** A workbook row at the hammer in NZ$, with what its copies hold and it lacks. */
function workbookRow(w, ls) {
  // Racing Post first: its prices are the bid in NZ$, BloodHorse's are in US$
  const by = [...ls].sort((a, b) => (a.source === "bloodhorse") - (b.source === "bloodhorse"));
  const first = (k) => w[k] ?? by.find((l) => l[k] !== null && l[k] !== undefined)?.[k] ?? null;
  const l = { ...w, sex: first("sex") };
  for (const k of ["sale_month", "horse"]) if (k in w) l[k] = first(k);
  if (isCopy(w)) Object.assign(l, { sale_key: COPY[w.sale_key][0], sale_name: COPY[w.sale_key][1], company: "New Zealand Bloodstock", region: "NZ", currency: "NZD" });
  const won = w.status === "sold" ? null : by.find((x) => x.status === "sold" && Number(x.price) > 0);
  if (won) return { ...l, status: "sold", price: Number(won.price), bid: null, currency: won.currency, buyer: won.buyer ?? w.buyer, ...(("price_gbp" in w) ? { price_gbp: won.price_gbp } : {}) };
  // the workbook reads a lot that never came to the ring as unsold: a copy that has it bought back says which it was
  if (w.status === "unsold") return ls.some((x) => x.status === "rna") ? { ...l, status: "rna" } : { ...l, status: "withdrawn" };
  if (!(Number(w.price) > 0)) return l;
  l.price = Math.round(Number(w.price) / nzFactor(w.year));
  if ("price_gbp" in w) l.price_gbp = gbp(l.price, l);
  return l;
}

export default { cleanNzb, isNzb, nzFactor };
