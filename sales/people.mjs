/**
 * Vendors and buyers, read off the sale lots (2 December 2026, for Mill Ridge: "We want to load our full sales database
 * and vendor database from Blandford ... Here it will have a US focus").
 *
 * Every lot carries who sold it and who bought it (sales/service.mjs slim). A vendor here is the consignor as the house
 * prints it, grouped without its agency number ("Mill Ridge Sales, Agent XVI" and "Mill Ridge Sales, Agent I" are
 * one vendor, Mill Ridge Sales; the agents are kept as a count). Money is in the lots' own currency: a region's
 * figures are only summed where every lot is in one currency (US: dollars), otherwise in pounds (price_gbp).
 *
 * Pure: lots in, tables out.
 */

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** The name a vendor or buyer is grouped under: without ", Agent XVI" / "(Agent)" / "Agt" and the case. */
export function partyKey(name) {
  const s = clean(name)
    .replace(/,?\s*\(?\bAgents?\b[^,)]*\)?\s*$/i, "")
    .replace(/,?\s*\bAgt\.?\s*[IVXLC\d]*\s*$/i, "")
    .replace(/[.,;]+$/, "")
    .trim();
  return s.toLowerCase();
}

/** Not a party: blanks, "-", "RNA", "Vendor", "Not sold", "Withdrawn". */
export function isParty(name) {
  const s = clean(name).toLowerCase();
  return Boolean(s) && !/^(-+|n\/?a|rna|r\.n\.a\.?|vendor|not sold|withdrawn|out|scratched|unsold|passed in|buy ?back|bought back)$/.test(s);
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** The price a region's figures add up: dollars for the US, pounds where currencies mix. */
export function moneyOf(region) {
  return region === "US" ? { field: "price", currency: "USD" } : { field: "price_gbp", currency: "GBP" };
}

export function filterLots(lots, { region = null, from = null, to = null, type = null, sale = null } = {}) {
  return lots.filter(
    (l) => (!region || l.region === region) && (!from || l.year >= from) && (!to || l.year <= to) && (!type || l.sale_type === type) && (!sale || l.sale_key === sale)
  );
}

/**
 * One row a vendor (role "vendor") or buyer (role "buyer"): lots, sold, not sold, withdrawn, gross, median, top price,
 * the years, the kinds of sale, and the agencies (vendors) or the vendors bought from (buyers).
 */
export function partyTable(lots, { role = "vendor", region = null, q = null, limit = 500, sort = "gross" } = {}) {
  const { field, currency } = moneyOf(region);
  const by = new Map();
  for (const l of lots) {
    const name = l[role];
    if (!isParty(name)) continue;
    const k = partyKey(name);
    if (!k) continue;
    let p = by.get(k);
    if (!p) by.set(k, (p = { key: k, names: new Map(), lots: 0, sold: 0, rna: 0, withdrawn: 0, prices: [], gross: 0, top: null, from: l.year, to: l.year, kinds: {} }));
    p.names.set(clean(name), (p.names.get(clean(name)) ?? 0) + 1);
    p.lots += 1;
    p.from = Math.min(p.from, l.year);
    p.to = Math.max(p.to, l.year);
    p.kinds[l.sale_type] = (p.kinds[l.sale_type] ?? 0) + 1;
    if (l.status === "sold") {
      p.sold += 1;
      const v = l[field];
      if (v > 0) {
        p.prices.push(v);
        p.gross += v;
        if (!p.top || v > p.top.price) p.top = { price: v, year: l.year, sale: l.sale_name ?? l.sale_key, lot: l.lot, sire: l.sire, sex: l.sex, type: l.sale_type };
      }
    } else if (l.status === "rna") p.rna += 1;
    else if (l.status === "withdrawn") p.withdrawn += 1;
  }
  const needle = clean(q).toLowerCase();
  const rows = [...by.values()]
    .filter((p) => !needle || p.key.includes(needle))
    .map((p) => {
      const names = [...p.names.entries()].sort((a, b) => b[1] - a[1]);
      const base = names[0][0].replace(/,?\s*\(?\bAgents?\b[^,)]*\)?\s*$/i, "").replace(/,?\s*\bAgt\.?\s*[IVXLC\d]*\s*$/i, "").trim();
      const offered = p.sold + p.rna;
      return {
        key: p.key,
        name: base || names[0][0],
        agencies: role === "vendor" ? names.length : undefined,
        lots: p.lots,
        sold: p.sold,
        rna: p.rna,
        withdrawn: p.withdrawn,
        clearance: offered ? Math.round((1000 * p.sold) / offered) / 1000 : null,
        gross: Math.round(p.gross),
        median: median(p.prices),
        average: p.prices.length ? Math.round(p.gross / p.prices.length) : null,
        top: p.top,
        from: p.from,
        to: p.to,
        kinds: p.kinds,
      };
    })
    .sort((a, b) => (sort === "lots" ? b.lots - a.lots : b.gross - a.gross || b.lots - a.lots));
  return { role, region, currency, total: rows.length, rows: rows.slice(0, limit) };
}

/** One vendor's or buyer's record: by year, by kind of sale, their best lots and who they dealt with most. */
export function partyRecord(lots, key, { role = "vendor", region = null, top = 50 } = {}) {
  const { field, currency } = moneyOf(region);
  const want = String(key ?? "").toLowerCase();
  const mine = lots.filter((l) => isParty(l[role]) && partyKey(l[role]) === want);
  if (!mine.length) return null;
  const other = role === "vendor" ? "buyer" : "vendor";
  const group = (keyOf) => {
    const m = new Map();
    for (const l of mine) {
      const k = keyOf(l);
      let g = m.get(k);
      if (!g) m.set(k, (g = { key: k, lots: 0, sold: 0, rna: 0, prices: [] }));
      g.lots += 1;
      if (l.status === "sold") {
        g.sold += 1;
        if (l[field] > 0) g.prices.push(l[field]);
      } else if (l.status === "rna") g.rna += 1;
    }
    return [...m.values()].map((g) => ({
      key: g.key,
      lots: g.lots,
      sold: g.sold,
      rna: g.rna,
      clearance: g.sold + g.rna ? Math.round((1000 * g.sold) / (g.sold + g.rna)) / 1000 : null,
      gross: Math.round(g.prices.reduce((a, b) => a + b, 0)),
      median: median(g.prices),
    }));
  };
  const counter = new Map();
  for (const l of mine) {
    if (!isParty(l[other])) continue;
    const k = partyKey(l[other]);
    const c = counter.get(k) ?? { name: clean(l[other]), lots: 0, gross: 0 };
    c.lots += 1;
    c.gross += l.status === "sold" && l[field] > 0 ? l[field] : 0;
    counter.set(k, c);
  }
  const sires = new Map();
  for (const l of mine) if (l.sire) sires.set(l.sire, (sires.get(l.sire) ?? 0) + 1);
  const names = [...new Set(mine.map((l) => clean(l[role])))];
  return {
    role,
    region,
    currency,
    key: want,
    names,
    byYear: group((l) => l.year).sort((a, b) => a.key - b.key),
    byKind: group((l) => l.sale_type).sort((a, b) => b.lots - a.lots),
    bySale: group((l) => `${l.year} ${l.sale_name ?? l.sale_key}`).sort((a, b) => b.key.localeCompare(a.key)).slice(0, 60),
    counterparties: [...counter.values()].sort((a, b) => b.gross - a.gross || b.lots - a.lots).slice(0, 25),
    sires: [...sires.entries()].map(([sire, n]) => ({ sire, lots: n })).sort((a, b) => b.lots - a.lots).slice(0, 25),
    lots: mine
      .slice()
      .sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1) || b.year - a.year)
      .slice(0, top)
      .map((l) => lotRow(l, field)),
  };
}

export function lotRow(l, field = "price") {
  return {
    year: l.year,
    sale: l.sale_name ?? l.sale_key,
    sale_key: l.sale_key,
    type: l.sale_type,
    lot: l.lot,
    horse: l.horse ?? null,
    sire: l.sire,
    dam: l.dam ?? null,
    sex: l.sex,
    foaling_year: l.foaling_year,
    vendor: l.vendor,
    buyer: l.buyer,
    status: l.status,
    price: l.status === "sold" ? l[field] ?? null : null,
    bid: l.status === "rna" ? l.bid ?? null : null,
    currency: field === "price" ? l.currency : "GBP",
  };
}

/** A page of lots, newest first, filtered by sale kind, year, sire, vendor or buyer. */
export function lotPage(lots, { region = null, q = null, sire = null, vendor = null, buyer = null, page = 1, limit = 100 } = {}) {
  const { field } = moneyOf(region);
  const needle = clean(q).toLowerCase();
  const kv = vendor ? String(vendor).toLowerCase() : null;
  const kb = buyer ? String(buyer).toLowerCase() : null;
  const ks = sire ? clean(sire).toLowerCase() : null;
  const hit = lots.filter(
    (l) =>
      (!ks || String(l.sire ?? "").toLowerCase().includes(ks)) &&
      (!kv || (isParty(l.vendor) && partyKey(l.vendor) === kv)) &&
      (!kb || (isParty(l.buyer) && partyKey(l.buyer) === kb)) &&
      (!needle || [l.sire, l.vendor, l.buyer, l.sale_name].some((v) => v && String(v).toLowerCase().includes(needle)))
  );
  hit.sort((a, b) => b.year - a.year || String(b.sale_key).localeCompare(String(a.sale_key)) || (Number(a.lot) || 0) - (Number(b.lot) || 0));
  const start = (page - 1) * limit;
  return { total: hit.length, page, limit, rows: hit.slice(start, start + limit).map((l) => lotRow(l, field)) };
}

/** The sales in a region: one row a sale and year. */
export function saleTable(lots) {
  const m = new Map();
  for (const l of lots) {
    const k = `${l.year}|${l.sale_key}`;
    let s = m.get(k);
    if (!s) m.set(k, (s = { year: l.year, sale_key: l.sale_key, sale: l.sale_name ?? l.sale_key, company: l.company, type: l.sale_type, lots: 0, sold: 0, rna: 0, prices: [] }));
    s.lots += 1;
    if (l.status === "sold") {
      s.sold += 1;
      if (l.price > 0) s.prices.push(l.price);
    } else if (l.status === "rna") s.rna += 1;
  }
  return [...m.values()]
    .map((s) => ({ ...s, prices: undefined, gross: Math.round(s.prices.reduce((a, b) => a + b, 0)), median: median(s.prices), top: s.prices.length ? Math.max(...s.prices) : null }))
    .sort((a, b) => b.year - a.year || b.gross - a.gross);
}
