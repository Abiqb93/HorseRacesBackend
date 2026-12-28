/**
 * The sales service: the lots held in memory for the pages, the fees they
 * are read against, the house feeds that keep them current, and the seed
 * that loads the workbooks.
 *
 * Reads: the market (by kind, region, year and sale), a kind's sire table,
 * a sire's record across kinds, a mare's produce, horses in training. All
 * served from one in-memory index built from the lots table (a few hundred
 * thousand rows, a few seconds) and rebuilt after every import and nightly.
 *
 * The workbooks are the user's own compilations and are not published in
 * this repository (it is public). They are loaded as gzipped NDJSON parts,
 * each accepted only if its SHA-256 is in seed-manifest.json — which holds
 * only the hashes — so the route cannot be used to write anything else.
 */
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { convert } from "./fx.mjs";
import { ensureSalesSchema, backfillDamCountry, fillDamCountry, upsertLots, dropSuperseded, dropRekeyed, logImport, LOTS_TABLE, IMPORTS_TABLE } from "./store.mjs";
import { TATTERSALLS, codeFor, fetchResults, reconcile } from "./tattersalls.mjs";
import { fetchExport as fetchArqana } from "./arqana.mjs";
import * as keeneland from "./keeneland.mjs";
import * as fasig from "./fasig.mjs";
import * as magicmillions from "./magicmillions.mjs";
import * as inglis from "./inglis.mjs";
import * as tattersallsireland from "./tattersallsireland.mjs";
import * as bbag from "./bbag.mjs";
import * as obs from "./obs.mjs";
import * as parsebot from "./parsebot.mjs";
import * as bloodhorse from "./bloodhorse.mjs";

/**
 * The houses read through one shape: `discover({ year })` lists a year's
 * sales, `fetchSale(id, { info })` reads one into lots. `idOf` turns the
 * label a module gives its lots back into the id it fetches by; BBAG's
 * label is the house's sale number, which it cannot be fetched by, so its
 * sales are kept current by the daily reading alone.
 */
export const FEEDS = {
  keeneland: { mod: keeneland, name: "Keeneland", idOf: (l) => String(l).replace(/^KEE-/, "") },
  fasig: { mod: fasig, name: "Fasig-Tipton", idOf: (l) => String(l).replace(/^FT-/, "") },
  magicmillions: { mod: magicmillions, name: "Magic Millions", idOf: String },
  inglis: { mod: inglis, name: "Inglis", idOf: String },
  tattersallsireland: { mod: tattersallsireland, name: "Tattersalls Ireland", idOf: String },
  bbag: { mod: bbag, name: "BBAG", idOf: null },
  obs: { mod: obs, name: "OBS", idOf: (l) => String(l).replace(/^OBS/, "") },
  // The companies none of the above reads (Goffs, Osarus, Goresbridge and the
  // rest), from Racing Post's results through parse.bot; a label is the sale's id.
  parsebot: { mod: parsebot, name: "Racing Post (parse.bot)", idOf: String },
  // The sales none of the above or the workbooks hold (Japan, New Zealand,
  // Saudi Arabia, the American state sales), from BloodHorse through
  // parse.bot, in US dollars; a label is the sale's id. Not a house: its lot
  // stands only where no other source holds the horse (LAST_RESORT).
  bloodhorse: { mod: bloodhorse, name: "BloodHorse (parse.bot)", idOf: String },
};
/** Sources read only where nothing else holds the horse (metrics.mjs lastResort). */
export const LAST_RESORT = new Set(["bloodhorse"]);
/** Goffs is read through the parsebot feed, and can still be sent in from the results notebook (importLots, sales/goffs.mjs). */
export const HOUSE_SOURCES = ["tattersalls", "arqana", ...Object.keys(FEEDS).filter((k) => !LAST_RESORT.has(k)), "goffs"];
import { KINDS, marketTable, marketLines, marketMedians, sireMedians, sireTable, hitTable, damRecord, feeFinder, figures, preferHouses, oneLotOnce, lastResort } from "./metrics.mjs";
import { nameKey } from "./normalise.mjs";
import { cleanNzb, isNzb } from "./nzb.mjs";
import { lotLink } from "./links.mjs";
import { runnerSales } from "./runners.mjs";
import { breedingLots } from "./breeding.mjs";
import { pinhookCohort, yearlingPinhookCohort, pinhookTable, returnsOf } from "./pinhook.mjs";

export const HINTS_TABLE = "sale_fee_hints";
const BUILD_PAGE = 50_000;
const CREATE_HINTS = `
  CREATE TABLE IF NOT EXISTS ${HINTS_TABLE} (
    sire_key VARCHAR(96) NOT NULL,
    cover_year SMALLINT NOT NULL,
    fee_gbp INT NOT NULL,
    PRIMARY KEY (sire_key, cover_year)
  )`;

const SITE = "https://www.blandfordbloodstock.tech";
const MANIFEST = path.join(path.dirname(new URL(import.meta.url).pathname), "seed-manifest.json");

/** What the lots held come from, and how many of each kind, region and year: the status, read from memory. */
export function coverageOf(lots) {
  const bySource = new Map();
  const byKind = new Map();
  for (const l of lots) {
    const sold = l.status === "sold" ? 1 : 0;
    const s = bySource.get(l.source) ?? bySource.set(l.source, { source: l.source, lots: 0, sold: 0, fromYear: l.year, toYear: l.year }).get(l.source);
    s.lots += 1;
    s.sold += sold;
    s.fromYear = Math.min(s.fromYear, l.year);
    s.toYear = Math.max(s.toYear, l.year);
    const k = `${l.sale_type}|${l.region}|${l.year}`;
    const c = byKind.get(k) ?? byKind.set(k, { type: l.sale_type, region: l.region, year: l.year, lots: 0, sold: 0 }).get(k);
    c.lots += 1;
    c.sold += sold;
  }
  return {
    bySource: [...bySource.values()],
    byKind: [...byKind.values()].sort((a, b) => a.type.localeCompare(b.type) || a.region.localeCompare(b.region) || a.year - b.year),
  };
}

/**
 * A lot as the index keeps it: the same fields in the same order for every
 * lot, so V8 gives them all one compact layout (deleting a field from a
 * row instead turns each into a dictionary, six times the memory), and
 * one shared copy of the strings that recur across hundreds of thousands
 * of rows (sale names, sires, statuses), which the database driver
 * otherwise gives every row its own copy of.
 */
const strings = new Map();
const shared = (v) => {
  if (typeof v !== "string") return v;
  const had = strings.get(v);
  if (had !== undefined) return had;
  strings.set(v, v);
  return v;
};
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
export function slim(r) {
  return {
    source: shared(r.source),
    company: shared(r.company ?? null),
    sale_key: shared(r.sale_key),
    sale_name: shared(r.sale_name ?? null),
    sale_tier: r.sale_tier ?? null,
    region: shared(r.region),
    year: r.year,
    sale_month: shared(r.sale_month ?? null),
    sale_type: shared(r.sale_type),
    lot: r.lot ?? null,
    sire: shared(r.sire ?? null),
    sire_key: shared(r.sire_key ?? null),
    dam_key: r.dam_key ?? null,
    sex: shared(r.sex ?? null),
    foaling_year: r.foaling_year ?? null,
    // Who sold it and who bought it (27 October 2026: "We also need to add
    // purchaser and vendor to all sales data"); a few thousand names, each
    // held once however many lots carry it.
    vendor: shared(r.vendor ?? null),
    buyer: shared(r.buyer ?? null),
    status: shared(r.status),
    after_sale: r.after_sale ?? 0,
    price: num(r.price),
    // the last bid on a lot bought back or led out unsold (30 November 2026: "she was not sold ... we could do with the
    // price of the RNA")
    bid: num(r.bid),
    currency: shared(r.currency ?? null),
    price_gbp: num(r.price_gbp),
  };
}

const safeJson = (v) => { try { return JSON.parse(v); } catch { return null; } };

export function createSalesService({ runQuery, log = console, fetchImpl = fetch, feeds = FEEDS, buildPage = BUILD_PAGE } = {}) {
  let index = null;
  let building = null;
  let feeData = null;
  let job = null;
  let lastJob = null;
  let seedChain = Promise.resolve();
  const seeds = [];

  async function ensure() {
    await ensureSalesSchema(runQuery);
    await runQuery(CREATE_HINTS, []);
    // the dam's country for lots already held, off the name as stored; in the background, as it can take a while
    backfillDamCountry(runQuery)
      .then((n) => n && log.log?.(`[sales] dam country filled on ${n} lots from the dam's name`))
      .catch((err) => log.warn?.(`[sales] dam country backfill: ${err.message}`));
  }

  /* ------------------------------------------------------------- fees */

  async function loadFees() {
    if (feeData && Date.now() - feeData.at < 12 * 3600 * 1000) return feeData;
    const get = async (p) => {
      const res = await fetchImpl(`${SITE}${p}`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
      return res.json();
    };
    let history = {};
    let ids = new Map();
    try {
      const [model, roster] = await Promise.all([get("/data/stallions/fee-model.json"), get("/data/stallions/index.json")]);
      history = model.history ?? {};
      // Two roster stallions can share a name (AUGUSTERODIN, CITY OF TROY):
      // the one standing in Europe wins for sales read in sterling.
      for (const s of roster.stallions ?? []) {
        const k = nameKey(s.n);
        const prev = ids.get(k);
        const europe = (s.regions ?? []).some((r) => /GB|IRE|FR|EUR|UK|GER|ITY/.test(r));
        if (!prev || (europe && !prev.europe)) ids.set(k, { id: s.id, europe, runners: Number(s.rnrs) || null });
      }
    } catch (err) {
      log.warn?.(`[sales] fee model not read: ${err.message}`);
    }
    const hints = new Map();
    for (const r of await runQuery(`SELECT sire_key, cover_year, fee_gbp FROM ${HINTS_TABLE}`, []).catch(() => [])) {
      hints.set(`${r.sire_key}|${r.cover_year}`, Number(r.fee_gbp));
    }
    const toGbp = (fee, ccy, year) => {
      const v = convert(fee, ccy, "GBP", String(year));
      return v ? Math.round(v) : null;
    };
    feeData = { at: Date.now(), feeFor: feeFinder({ history, idOf: (k) => ids.get(k)?.id ?? null, hints, toGbp }), roster: ids.size, hints: hints.size, hintMap: hints, ids };
    return feeData;
  }

  /* ------------------------------------------------------------ index */

  async function build() {
    if (building) return building;
    building = (async () => {
      const t0 = Date.now();
      // Read in pages by id, each with its own time limit: the table
      // outgrew what one statement could read in four minutes while the
      // feeds were writing to it.
      const raw = [];
      for (let after = 0; ; ) {
        const page = await runQuery(
          `SELECT /*+ MAX_EXECUTION_TIME(240000) */ id, source, company, sale_key, sale_name, sale_tier, region, year, sale_month, sale_type, lot, sire, sire_key, dam_key,
                  sex, foaling_year, vendor, buyer, status, after_sale, price, bid, currency, price_gbp
             FROM ${LOTS_TABLE} WHERE id > ? ORDER BY id LIMIT ${Number(buildPage)}`,
          [after],
        );
        for (const l of page) {
          after = Math.max(after, Number(l.id));
          raw.push(slim(l));
        }
        if (page.length < buildPage) break;
      }
      // A horse a house's results hold is read from them, not a workbook too;
      // and a lot a feed lists on two pages of one sale is read once.
      // New Zealand Bloodstock's lots, held under three sources' names, are settled lot by lot first (sales/nzb.mjs) and
      // so left alone after it: by horse and year, a yearling of January sold on in November would give way to itself.
      const preferred = preferHouses(cleanNzb(raw), new Set(HOUSE_SOURCES));
      const { lots, dropped: twice } = oneLotOnce(lastResort(preferred.lots, LAST_RESORT, { settled: isNzb }).lots);
      const dropped = preferred.dropped;
      const fees = await loadFees();
      const lines = marketLines(lots, fees.feeFor);
      const medians = marketMedians(lots);
      const tables = new Map();
      for (const type of KINDS) {
        for (const region of [null, "EU", "US", "AUS", "NZ"]) {
          const t = sireTable(lots, { type, region, feeFor: fees.feeFor, lines, medians });
          if (t.rows.length) tables.set(`${type}|${region ?? "ALL"}`, t);
        }
      }
      const hit = new Map();
      for (const region of [null, "EU", "US"]) {
        const t = hitTable(lots, { region });
        if (t.rows.length) hit.set(region ?? "ALL", t);
      }
      index = {
        builtAt: new Date().toISOString(),
        tookMs: Date.now() - t0,
        lots,
        coverage: coverageOf(lots),
        workbookTwice: dropped,
        market: marketTable(lots),
        tables,
        hit,
        sireMedians: sireMedians(lots),
        marketMedians: medians,
        fees: { roster: fees.roster, hints: fees.hints, lines: lines.size },
        feeFor: fees.feeFor,
        // The market's lines and the workbooks' fees by covering year, for
        // the commercial forecast (breeding/commercial.mjs).
        lines: Object.fromEntries(lines),
        hintMap: fees.hintMap ?? new Map(),
      };
      log.log?.(`[sales] index: ${lots.length} lots in ${index.tookMs} ms (${dropped} workbook lots a house also holds left out, ${twice} lots listed twice read once)`);
      return index;
    })().finally(() => {
      building = null;
    });
    return building;
  }

  const ready = async () => index ?? build();

  /**
   * The index for a page's request: the one held, or, while the first
   * one after a restart is still being built, an error the routes answer
   * with 503 at once, rather than holding the request open for minutes.
   */
  const readyNow = async () => {
    if (index) return index;
    build().catch((err) => log.warn?.(`[sales] index not built: ${err.message}`));
    const err = new Error("the sales figures are being built after a restart; try again in a minute or two");
    err.code = "SALES_BUILDING";
    throw err;
  };

  /* ------------------------------------------------------------ reads */

  async function market({ type = null, region = null } = {}) {
    const ix = await readyNow();
    const keep = (c) => (!type || c.type === type) && (!region || c.region === region);
    return { builtAt: ix.builtAt, cells: ix.market.cells.filter(keep), sales: ix.market.sales.filter(keep) };
  }

  async function sires({ type = "yearling", region = null, limit = 2000 } = {}) {
    const ix = await readyNow();
    const t = ix.tables.get(`${type}|${region ?? "ALL"}`);
    if (!t) return { type, region, years: [], rows: [], builtAt: ix.builtAt };
    return { ...t, rows: t.rows.slice(0, limit), builtAt: ix.builtAt };
  }

  /** One sire's tables and every lot of his, newest first (2 December 2026: "no 300 lot cap. We need all history"); `limit` trims them. */
  async function sire(key, { limit = Infinity } = {}) {
    const ix = await readyNow();
    const k = nameKey(key);
    const out = {};
    for (const [tk, t] of ix.tables) {
      const row = t.rows.find((r) => r.sireKey === k);
      if (row) out[tk] = { ...row, years: t.years };
    }
    const hitRow = ix.hit.get("ALL")?.rows.find((r) => r.sireKey === k) ?? null;
    const lots = ix.lots
      .filter((l) => l.sire_key === k && KINDS.includes(l.sale_type))
      .sort((a, b) => b.year - a.year || (b.price_gbp ?? 0) - (a.price_gbp ?? 0));
    const total = lots.length;
    return { sireKey: k, tables: out, hit: hitRow, lots: Number.isFinite(limit) ? lots.slice(0, limit) : lots, lotsTotal: total, builtAt: ix.builtAt };
  }

  /**
   * A sire's lots with the horse, the dam and the sale month, read from the lots table (the index keeps none of the
   * three). Mill Ridge's sales results (3 December 2026: "sales results by our stallions, ordered by recency and top sale
   * price ... match the breeder"). A lot two feeds hold is kept once, the house's own results first, as the index does.
   * `raw` gives New Zealand Bloodstock's lots as the table holds them, copies and all: the site's sales record is built off it.
   */
  async function sireLots(key, { region = null, from = null, raw = false } = {}) {
    const k = nameKey(key);
    const where = ["sire_key = ?"];
    const params = [k];
    // some of New Zealand's lots of 2015-2017 are held under an Australian sale's name (sales/nzb.mjs)
    if (region === "NZ" && !raw) where.push("region IN ('NZ', 'AUS')");
    else if (region) { where.push("region = ?"); params.push(region); }
    if (from) { where.push("year >= ?"); params.push(Number(from)); }
    const rows = await runQuery(
      `SELECT /*+ MAX_EXECUTION_TIME(60000) */ source, company, sale_key, sale_name, region, year, sale_month, sale_type, lot, horse, sire, dam,
              dam_key, sex, foaling_year, vendor, buyer, status, after_sale, price, bid, currency
         FROM ${LOTS_TABLE} WHERE ${where.join(" AND ")}`,
      params,
    );
    const best = new Map();
    for (const r of rows) {
      const id = [r.sale_key, r.year, String(r.lot ?? "").trim(), r.dam_key ?? ""].join("|");
      const had = best.get(id);
      if (!had || (HOUSE_SOURCES.includes(r.source) && !HOUSE_SOURCES.includes(had.source))) best.set(id, r);
    }
    const held = [...best.values()].map((r) => ({ ...r, price: r.price == null ? null : Number(r.price), bid: r.bid == null ? null : Number(r.bid) }));
    // at_hammer: a New Zealand price needs nothing more done to it
    const lots = raw ? held : cleanNzb(held).filter((l) => !/^(AUS|NZ)$/.test(region ?? "") || l.region === region).map((l) => (l.region === "NZ" ? { ...l, at_hammer: 1 } : l));
    lots.sort((a, b) => String(b.sale_month ?? b.year).localeCompare(String(a.sale_month ?? a.year)) || (b.price ?? 0) - (a.price ?? 0));
    return { sireKey: k, total: lots.length, lots };
  }

  /**
   * Every lot out of one dam, read from the lots table with the horse's name, the house's sale code and the sale month
   * (the index keeps none of the three), each with its catalogue page at the house where the code gives one
   * (sales/links.mjs). The pedigree references on a horse's page: its brothers and sisters in the ring, newest first.
   * A lot two feeds hold is kept once, the house's own results first, as sireLots does.
   */
  async function relations(key) {
    const k = nameKey(key);
    if (!k) return { damKey: k, total: 0, lots: [] };
    const rows = await runQuery(
      `SELECT /*+ MAX_EXECUTION_TIME(60000) */ source, company, sale_key, sale_name, sale_label, region, year, sale_month, sale_type, lot,
              horse, sire, dam, dam_key, dam_country, sex, foaling_year, vendor, buyer, status, after_sale, price, bid, currency, price_gbp
         FROM ${LOTS_TABLE} WHERE dam_key = ?`,
      [k],
    );
    // the house's own row first, then one that gives a catalogue link
    const rank = (r) => (HOUSE_SOURCES.includes(r.source) ? 2 : 0) + (lotLink(r) ? 1 : 0);
    const best = new Map();
    for (const r of rows) {
      const id = [r.sale_key, r.year, String(r.lot ?? "").trim()].join("|");
      const had = best.get(id);
      if (!had || rank(r) > rank(had)) best.set(id, r);
    }
    const n = (v) => (v == null ? null : Number(v));
    const lots = cleanNzb([...best.values()]).map((r) => ({
      year: r.year, month: r.sale_month ?? null, company: r.company ?? null, sale: r.sale_name ?? r.sale_key, saleKey: r.sale_key, saleCode: r.sale_label ?? null,
      region: r.region ?? null, type: r.sale_type, lot: r.lot ?? null, horse: r.horse ?? null, sire: r.sire ?? null, dam: r.dam ?? null,
      damCountry: r.dam_country ?? null, sex: r.sex ?? null,
      foaled: r.foaling_year ?? null, vendor: r.vendor ?? null, buyer: r.buyer ?? null, status: r.status, afterSale: Boolean(r.after_sale),
      price: n(r.price), bid: n(r.bid), currency: r.currency ?? null, priceGbp: n(r.price_gbp), link: lotLink(r),
    }));
    lots.sort((a, b) => String(b.month ?? b.year).localeCompare(String(a.month ?? a.year)) || (b.price ?? 0) - (a.price ?? 0));
    return { damKey: k, total: lots.length, lots };
  }

  async function dam(key) {
    const ix = await readyNow();
    return damRecord(ix.lots, nameKey(key), { sireMedians: ix.sireMedians });
  }

  /** Each runner's own lots (sales/runners.mjs), keyed as the caller keyed them. */
  async function runners(list = []) {
    const ix = await readyNow();
    const out = {};
    for (const r of list) if (r?.key) out[r.key] = runnerSales(ix.lots, r);
    return { builtAt: ix.builtAt, runners: out };
  }

  /**
   * What the commercial forecast reads: the yearling and foal tables of a
   * region with every year, the market's cells, its lines, and the fees
   * the workbooks give each sire by covering year, in sterling.
   */
  async function commercialInputs({ region = "EU" } = {}) {
    const ix = await readyNow();
    const fees = new Map();
    for (const [k, fee] of ix.hintMap ?? []) {
      const [sireKey, year] = k.split("|");
      if (!fees.has(sireKey)) fees.set(sireKey, []);
      fees.get(sireKey).push([Number(year), Math.round(fee)]);
    }
    for (const list of fees.values()) list.sort((a, b) => a[0] - b[0]);
    // His runners worldwide on the roster: how much of him Timeform's
    // British and Irish runners are (breeding/commercial.mjs).
    const runners = new Map();
    for (const [k, v] of (await loadFees()).ids ?? []) if (v.runners) runners.set(k, v.runners);
    return {
      builtAt: ix.builtAt,
      yearlings: ix.tables.get(`yearling|${region}`)?.rows ?? [],
      foals: ix.tables.get(`foal|${region}`)?.rows ?? [],
      cells: ix.market.cells.filter((c) => c.region === region),
      lines: ix.lines ?? {},
      fees,
      runners,
    };
  }

  /** Fillies and mares sold as breeding stock or out of training, lot by lot (sales/breeding.mjs). */
  //
  // Read from the lots table, not the index: the index keeps only what the
  // market tables need and leaves out the horse's name, the dam's, the
  // record and the bid, which are exactly what a valuation joins on. The
  // first version read the index and returned every lot without a name.
  async function breeding(opts = {}) {
    const where = ["sale_type IN ('breeding', 'hit')", "id > ?"];
    const params = [];
    if (opts.region) { where.push("region = ?"); params.push(opts.region); }
    if (opts.from) { where.push("year >= ?"); params.push(opts.from); }
    if (opts.to) { where.push("year <= ?"); params.push(opts.to); }
    const rows = [];
    for (let after = 0; ; ) {
      const page = await runQuery(
        `SELECT /*+ MAX_EXECUTION_TIME(120000) */ id, source, company, sale_key, sale_name, sale_label, region, year, sale_month, sale_type,
                lot, horse, sire, dam, dam_key, sex, foaling_year, vendor, buyer, status, price, bid, currency, price_gbp, record
           FROM ${LOTS_TABLE} WHERE ${where.join(" AND ")} ORDER BY id LIMIT ${Number(buildPage)}`,
        [after, ...params],
      );
      for (const r of page) {
        after = Math.max(after, Number(r.id));
        rows.push({ ...r, record: typeof r.record === "string" ? safeJson(r.record) : r.record ?? null });
      }
      if (page.length < buildPage) break;
    }
    const lots = breedingLots(rows, opts);
    return { builtAt: new Date().toISOString(), count: lots.length, lots };
  }

  /**
   * The pinhook cohort of a region (sales/pinhook.mjs), worked out on the
   * first request after each build and held with the index, so a restart
   * is no slower for it.
   */
  async function cohortOf(region = "EU", start = "foal") {
    const ix = await readyNow();
    ix.pinhook ??= new Map();
    const key = `${start}|${region}`;
    if (!ix.pinhook.has(key)) {
      const args = { region, feeFor: ix.feeFor, sireMedians: ix.sireMedians, marketMedians: ix.marketMedians ?? new Map() };
      ix.pinhook.set(key, start === "yearling" ? yearlingPinhookCohort(ix.lots, args) : pinhookCohort(ix.lots, args));
    }
    return { ix, cohort: ix.pinhook.get(key) };
  }

  /**
   * Pinhooking returns, grouped: foal to yearling or to two-year-old, or with `start` "yearling" yearling to
   * two-year-old (12 December 2026: "build the 2yo match").
   */
  async function pinhook({ region = "EU", to = "yearling", by = "year", minBought = 1, start = "foal" } = {}) {
    const { ix, cohort } = await cohortOf(region, start);
    return { builtAt: ix.builtAt, ...pinhookTable(cohort, { to: start === "yearling" ? "2yo" : to, by, minBought }) };
  }

  /** The cohort itself, a page at a time: one row per foal (or yearling) offered, the training set for the models. */
  async function pinhookCohortPage({ region = "EU", from = 2015, to = 9999, page = 1, limit = 5000, start = "foal" } = {}) {
    const { ix, cohort } = await cohortOf(region, start);
    const rows = cohort.rows.filter((r) => (r.buy ?? r.foal).year >= from && (r.buy ?? r.foal).year <= to);
    const first = (Math.max(1, page) - 1) * limit;
    return { builtAt: ix.builtAt, region, start, from, to, page, limit, total: rows.length, pages: Math.ceil(rows.length / limit), skipped: cohort.skipped, rows: rows.slice(first, first + limit) };
  }

  /** One sire's foals (or yearlings) as pinhooks: his returns at each stage, and his horses. */
  async function pinhookSire(key, { region = "EU", start = "foal" } = {}) {
    const { ix, cohort } = await cohortOf(region, start);
    const k = nameKey(key);
    const rows = cohort.rows.filter((r) => r.sireKey === k);
    if (start === "yearling") return { builtAt: ix.builtAt, sireKey: k, region, start, twoyo: returnsOf(rows, "2yo"), rows };
    return { builtAt: ix.builtAt, sireKey: k, region, yearling: returnsOf(rows, "yearling"), twoyo: returnsOf(rows, "2yo"), rows };
  }

  async function hit({ region = null } = {}) {
    const ix = await readyNow();
    return { ...(ix.hit.get(region ?? "ALL") ?? { rows: [], years: [] }), builtAt: ix.builtAt };
  }

  /** What is held and how the feeds went. `quick` leaves the database out: the job, the seeds, the index. */
  async function status({ quick = false } = {}) {
    if (quick) {
      return {
        index: index ? { builtAt: index.builtAt, lots: index.lots.length, tookMs: index.tookMs, fees: index.fees, workbookTwice: index.workbookTwice } : null,
        ...(index?.coverage ?? { bySource: [], byKind: [] }),
        job: job ? { ...job.state, results: job.state.results.slice(-5) } : null,
        lastJob,
        seeds,
      };
    }
    // Counting the whole table can take minutes while a feed is writing to
    // it; the counts are given up after 20 seconds and the index's used.
    const counted = await Promise.all([
      runQuery(`SELECT /*+ MAX_EXECUTION_TIME(20000) */ source, COUNT(*) AS lots, SUM(status = 'sold') AS sold, MIN(year) AS fromYear, MAX(year) AS toYear FROM ${LOTS_TABLE} GROUP BY source`, []),
      runQuery(`SELECT /*+ MAX_EXECUTION_TIME(20000) */ sale_type AS type, region, year, COUNT(*) AS lots, SUM(status = 'sold') AS sold FROM ${LOTS_TABLE} GROUP BY sale_type, region, year ORDER BY sale_type, region, year`, []),
    ]).catch((err) => ({ error: err.message }));
    const fallback = index?.coverage ?? { bySource: [], byKind: [] };
    const [bySource, byKind] = counted.error ? [fallback.bySource, fallback.byKind] : counted;
    const imports = await runQuery(`SELECT source, sale_key, sale_label, year, lots, sold, reconcile, note, error, at FROM ${IMPORTS_TABLE} ORDER BY id DESC LIMIT 60`, []);
    return {
      index: index ? { builtAt: index.builtAt, lots: index.lots.length, tookMs: index.tookMs, fees: index.fees } : null,
      counts: counted.error ? `from the index (${counted.error})` : "from the table",
      bySource: bySource.map((r) => ({ ...r, lots: Number(r.lots), sold: Number(r.sold) })),
      byKind: byKind.map((r) => ({ ...r, lots: Number(r.lots), sold: Number(r.sold) })),
      imports: imports.map((r) => ({ ...r, reconcile: typeof r.reconcile === "string" ? JSON.parse(r.reconcile) : r.reconcile })),
      job: job ? { ...job.state } : null,
      lastJob,
      seeds,
    };
  }

  /* ------------------------------------------------------------- feeds */

  /** One Tattersalls sale fetched, checked against the house's totals and written. */
  async function importTattersalls(code) {
    const out = await fetchResults(code, { fetchImpl });
    if (!out.lots.length) return { code, lots: 0, note: "no lots on the page" };
    const rec = reconcile(out);
    await upsertLots(runQuery, out.lots);
    const dropped = await dropSuperseded(runQuery, { saleKey: out.sale.key, year: out.year, source: "tattersalls" });
    const sold = out.lots.filter((l) => l.status === "sold").length;
    await logImport(runQuery, { source: "tattersalls", saleKey: out.sale.key, saleLabel: code, year: out.year, lots: out.lots.length, sold, reconcile: rec, note: dropped ? `replaced ${dropped} workbook rows` : null });
    return { code, lots: out.lots.length, sold, verdict: rec?.verdict ?? null, replaced: dropped };
  }

  /**
   * A list of sales read one at a time in the background, the index rebuilt
   * at the end. One job at a time; asking again while one runs reports it.
   */
  /**
   * One sale's import, given up after `ms`: a fetch or a write that never
   * returns would otherwise hold the job, and every job after it, for good.
   */
  const bounded = (work, ms, what) =>
    Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in ${Math.round(ms / 1000)} s`)), ms).unref?.())]);

  function runJob(house, items, importOne, { pauseMs = 500, meta = {}, skip = null, itemTimeoutMs: limit } = {}) {
    const itemTimeoutMs = limit ?? 10 * 60_000;
    if (job) return { running: true, state: job.state };
    const state = { house, ...meta, startedAt: new Date().toISOString(), done: 0, total: Array.isArray(items) ? items.length : null, skipped: 0, results: [] };
    job = { state };
    (async () => {
      // A list, or a function that finds it (a house's sales of some years).
      const list = Array.isArray(items) ? items : await items(state);
      state.total = list.length;
      const held = skip ? await skip() : new Set();
      for (const item of list) {
        if (held.has(String(item?.id ?? item))) {
          state.skipped += 1;
          state.done += 1;
          continue;
        }
        try {
          const r = await bounded(importOne(item), itemTimeoutMs, String(item?.id ?? item));
          if (r.lots) state.results.push(r);
        } catch (err) {
          state.results.push({ item: item?.id ?? item, error: err.message });
          await logImport(runQuery, { source: house, saleLabel: String(item?.id ?? item), year: item?.year ?? null, error: err.message }).catch(() => {});
        }
        state.done += 1;
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      }
    })()
      .catch((err) => {
        state.error = err.message;
      })
      .finally(async () => {
        state.finishedAt = new Date().toISOString();
        lastJob = state;
        job = null;
        await build().catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
      });
    return { started: true, state };
  }

  /**
   * The sales of a house already read in full: imported without an error,
   * with lots, in a year before this one (this year's may still be
   * selling). A run asked to skip them picks up where a restart cut one off.
   */
  const heldLabels = (source, toLabel = String) => async () => {
    const rows = await runQuery(
      `SELECT DISTINCT sale_label FROM ${IMPORTS_TABLE} WHERE source = ? AND error IS NULL AND lots > 0 AND year < ?`,
      [source, new Date().getFullYear()],
    );
    return new Set(rows.map((r) => toLabel(r.sale_label)));
  };

  /** Every Tattersalls sale in a range of years, one at a time, in the background. */
  function runTattersalls({ from, to, prefixes = Object.keys(TATTERSALLS), pauseMs = 500, skipHeld = false } = {}) {
    const codes = [];
    for (let y = from; y <= to; y += 1) for (const p of prefixes) codes.push(codeFor(p, y));
    return runJob("tattersalls", codes, importTattersalls, { pauseMs, meta: { from, to }, skip: skipHeld ? heldLabels("tattersalls") : null });
  }

  /**
   * One Arqana sale, by its number, read from the house's export and
   * written. The workbook's rows for the same sale and year give way.
   * Arqana publishes no totals beside the export, so there is nothing to
   * reconcile against; the figures are the house's own lot by lot.
   */
  async function importArqana(venid) {
    const out = await fetchArqana(venid, { fetchImpl });
    if (!out.sale || !out.lots.length) return { venid, title: out.title, lots: 0 };
    await upsertLots(runQuery, out.lots);
    const dropped = await dropSuperseded(runQuery, { saleKey: out.sale.key, year: out.sale.year, source: "arqana" });
    const sold = out.lots.filter((l) => l.status === "sold").length;
    const catalogued = out.lots.filter((l) => l.status === "catalogued").length;
    await logImport(runQuery, {
      source: "arqana", saleKey: out.sale.key, saleLabel: `ARQ${venid}`, year: out.sale.year, lots: out.lots.length, sold,
      note: [out.title, catalogued ? `${catalogued} not yet through the ring` : null, dropped ? `replaced ${dropped} workbook rows` : null].filter(Boolean).join("; "),
    });
    return { venid, title: out.title, key: out.sale.key, year: out.sale.year, lots: out.lots.length, sold, catalogued, replaced: dropped };
  }

  /** A run of Arqana's sale numbers (186 is August 2014), in the background. */
  function runArqana({ from, to, pauseMs = 500, skipHeld = false } = {}) {
    const venids = [];
    for (let v = from; v <= to; v += 1) venids.push(v);
    return runJob("arqana", venids, importArqana, { pauseMs, meta: { from, to }, skip: skipHeld ? heldLabels("arqana", (l) => String(l).replace(/^ARQ/, "")) : null });
  }

  const heldArqana = async (where, params) =>
    (await runQuery(`SELECT DISTINCT sale_label FROM ${LOTS_TABLE} WHERE source = 'arqana' AND ${where}`, params))
      .map((r) => Number(String(r.sale_label).replace(/^ARQ/, "")))
      .filter(Number.isFinite);

  /**
   * Arqana kept current. Sales are numbered in order, so the daily reading
   * looks again at this year's sales and at the numbers either side of the
   * newest one held (a catalogue appears weeks before the sale and the
   * numbers are not always issued in sale order). The live reading looks
   * only at the sales with lots not yet through the ring.
   */
  async function refreshArqana({ years = [new Date().getFullYear()], live = false, ahead = 15, behind = 20 } = {}) {
    let venids;
    if (live) {
      venids = await heldArqana(`status = 'catalogued' AND year IN (${years.map(() => "?").join(", ")})`, years);
    } else {
      const thisYear = await heldArqana(`year IN (${years.map(() => "?").join(", ")})`, years);
      const all = await heldArqana("1 = 1", []);
      const top = all.length ? Math.max(...all) : 400;
      const near = [];
      for (let v = top - behind; v <= top + ahead; v += 1) if (!all.includes(v)) near.push(v);
      venids = [...new Set([...thisYear, ...near])].sort((a, b) => a - b);
    }
    const results = [];
    for (const v of venids) {
      try {
        const r = await importArqana(v);
        if (r.lots) results.push(r);
      } catch (err) {
        results.push({ venid: v, error: err.message });
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (results.some((r) => r.lots)) await build().catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
    return results;
  }

  /**
   * The house's sales of a year kept current: every sale of `years` read
   * again (daily), or only those still being sold — a sale whose last
   * reading had lots catalogued but not yet through the ring (live).
   */
  async function refreshTattersalls({ years = [new Date().getFullYear()], live = false } = {}) {
    let codes = [];
    if (live) {
      const rows = await runQuery(
        `SELECT DISTINCT sale_label FROM ${LOTS_TABLE} WHERE source = 'tattersalls' AND status = 'catalogued' AND year IN (${years.map(() => "?").join(", ")})`,
        years,
      );
      codes = rows.map((r) => r.sale_label).filter(Boolean);
    } else {
      for (const y of years) for (const p of Object.keys(TATTERSALLS)) codes.push(codeFor(p, y));
    }
    const results = [];
    for (const code of codes) {
      try {
        results.push(await importTattersalls(code));
      } catch (err) {
        results.push({ code, error: err.message });
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (results.some((r) => r.lots)) await build().catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
    return results;
  }

  /**
   * One sale of a house read through FEEDS and written. The workbook's
   * rows for the same sale and year give way, as for Tattersalls; the
   * house's totals, where it publishes them, are reconciled against.
   */
  async function importHouse(house, id, info = null) {
    const feed = feeds[house];
    if (!feed) throw new Error(`no feed for ${house}`);
    const out = await feed.mod.fetchSale(id, { fetchImpl, info: info?.key ? info : null });
    if (!out?.sale || !out.lots?.length) return { house, id, title: out?.title ?? info?.title ?? null, lots: 0 };
    await upsertLots(runQuery, out.lots);
    // A sale read again under different keys (a rule that files it changed)
    // leaves no rows behind under the old ones.
    await dropRekeyed(runQuery, { source: house, lots: out.lots });
    let dropped = 0;
    // A key that gathers several sales ("-OTHER") gives way only horse by horse (as importLots).
    for (const k of new Set(out.lots.filter((l) => !/-OTHER$/.test(l.sale_key)).map((l) => `${l.sale_key}|${l.year}`))) {
      const [saleKey, year] = k.split("|");
      dropped += await dropSuperseded(runQuery, { saleKey, year: Number(year), source: house });
    }
    const rec = out.totals && typeof feed.mod.reconcile === "function" ? feed.mod.reconcile(out) : null;
    const sold = out.lots.filter((l) => l.status === "sold").length;
    const catalogued = out.lots.filter((l) => l.status === "catalogued").length;
    await logImport(runQuery, {
      source: house, saleKey: out.sale.key, saleLabel: out.lots[0].sale_label, year: out.sale.year, lots: out.lots.length, sold, reconcile: rec,
      note: [out.title, catalogued ? `${catalogued} not yet through the ring` : null, dropped ? `replaced ${dropped} workbook rows` : null].filter(Boolean).join("; "),
    });
    return { house, id, title: out.title, key: out.sale.key, year: out.sale.year, lots: out.lots.length, sold, catalogued, replaced: dropped, verdict: rec?.verdict ?? null };
  }

  /**
   * A house's lots read elsewhere and sent in (Goffs: the results
   * notebook's CSV, read by sales/goffs.mjs), written as a feed's are. The
   * workbook's rows of a sale-year give way to them, except under a key
   * that gathers several sales ("-OTHER"), where only the horses they hold
   * give way (the index's preferHouses). The index is rebuilt behind.
   */
  async function importLots(source, lots, sales = []) {
    await upsertLots(runQuery, lots);
    let dropped = 0;
    for (const k of new Set(lots.filter((l) => !/-OTHER$/.test(l.sale_key)).map((l) => `${l.sale_key}|${l.year}`))) {
      const [saleKey, year] = k.split("|");
      dropped += await dropSuperseded(runQuery, { saleKey, year: Number(year), source });
    }
    for (const s of sales) {
      if (!s.lots) continue;
      await logImport(runQuery, {
        source, saleKey: s.key, saleLabel: s.label, year: s.year, lots: s.lots, sold: s.sold,
        note: [s.title, s.leftOut ? `${s.leftOut} left out` : null].filter(Boolean).join("; "),
      });
    }
    // After any build already under way, which would not hold these lots.
    if (lots.length) Promise.resolve(building).catch(() => {}).then(() => build()).catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
    return { source, lots: lots.length, sold: lots.filter((l) => l.status === "sold").length, replaced: dropped, rebuilding: lots.length > 0 };
  }

  /** A house's sales found year by year and read one at a time, in the background. */
  function runHouse(house, { from, to, pauseMs = 1000, skipHeld = false, itemTimeoutMs } = {}) {
    const feed = feeds[house];
    if (!feed) throw new Error(`no feed for ${house}`);
    const find = async (state) => {
      const all = [];
      for (let y = from; y <= to; y += 1) {
        try {
          all.push(...(await feed.mod.discover({ year: y, fetchImpl })));
        } catch (err) {
          state.results.push({ item: `discover ${y}`, error: err.message });
        }
      }
      return all;
    };
    return runJob(house, find, (entry) => importHouse(house, entry.id, entry), {
      pauseMs, meta: { from, to }, skip: skipHeld && feed.idOf ? heldLabels(house, feed.idOf) : null, itemTimeoutMs,
    });
  }

  /**
   * A house kept current. Daily: the sales of `years` within a month or so
   * of today (a sale's results settle in the weeks after it; a catalogue
   * appears weeks before), and any with lots still to go through the ring.
   * Live: only those with lots still to go through the ring.
   */
  const SETTLED_DAYS = 7;
  async function refreshHouse(house, { years = [new Date().getFullYear()], live = false, now = new Date() } = {}) {
    const feed = feeds[house];
    const pending = !feed.idOf ? [] : (
      await runQuery(
        `SELECT DISTINCT sale_label FROM ${LOTS_TABLE} WHERE source = ? AND status = 'catalogued' AND year IN (${years.map(() => "?").join(", ")})`,
        [house, ...years],
      )
    ).map((r) => feed.idOf(r.sale_label));
    if (live && !feed.idOf) return [];
    const entries = new Map(pending.map((id) => [id, { id }]));
    // A sale already read with nothing left to go through the ring is read again at most every SETTLED_DAYS, not
    // every day while it is within a month of today (parse.bot audit, 8 December 2026: each read is a paid call).
    const recent = new Set();
    if (!live && feed.idOf) {
      const since = new Date(now.getTime() - SETTLED_DAYS * 86400000);
      for (const r of await runQuery(
        `SELECT DISTINCT sale_label FROM ${IMPORTS_TABLE} WHERE source = ? AND error IS NULL AND lots > 0 AND at >= ?`,
        [house, since],
      )) recent.add(String(feed.idOf(r.sale_label)));
    }
    if (!live) {
      const monthNo = (m) => (/^\d{4}-\d{2}/.test(String(m)) ? Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) : null);
      const here = now.getFullYear() * 12 + now.getMonth() + 1;
      for (const y of years) {
        for (const e of await feed.mod.discover({ year: y, fetchImpl })) {
          const m = monthNo(e.month);
          if (recent.has(String(e.id)) && !pending.map(String).includes(String(e.id))) continue;
          if (m === null || Math.abs(m - here) <= 1) entries.set(String(e.id), e);
          else if (entries.has(String(e.id))) entries.set(String(e.id), e);
        }
      }
    }
    const results = [];
    for (const e of entries.values()) {
      try {
        const r = await importHouse(house, e.id, e);
        if (r.lots) results.push(r);
      } catch (err) {
        results.push({ house, id: e.id, error: err.message });
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (results.some((r) => r.lots)) await build().catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
    return results;
  }

  /* -------------------------------------------------------------- seed */

  function manifest() {
    try {
      return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
    } catch {
      return { parts: [] };
    }
  }

  /**
   * A part of the seed: gzipped NDJSON, accepted only if its SHA-256 is in
   * the manifest. Lots go to the lots table; fee hints to theirs.
   */
  async function acceptSeed(buffer) {
    const sha = crypto.createHash("sha256").update(buffer).digest("hex");
    const part = manifest().parts.find((p) => p.sha256 === sha);
    if (!part) return { accepted: false, sha256: sha };
    const lines = zlib.gunzipSync(buffer).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (part.kind === "fee-hints") {
      for (let i = 0; i < lines.length; i += 1000) {
        const chunk = lines.slice(i, i + 1000);
        await runQuery(
          `INSERT INTO ${HINTS_TABLE} (sire_key, cover_year, fee_gbp) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")} ON DUPLICATE KEY UPDATE fee_gbp = VALUES(fee_gbp)`,
          chunk.flatMap((h) => [h.sire_key, h.cover_year, h.fee_gbp]),
        );
      }
      feeData = null;
      return { accepted: true, part: part.name, rows: lines.length };
    }
    if (part.kind === "dam-country") {
      const out = await fillDamCountry(runQuery, lines, { company: part.company });
      await logImport(runQuery, { source: part.source ?? "seed", saleLabel: part.name, lots: out.filled, sold: 0, note: `dam country: ${out.filled} of ${out.rows} rows filled` });
      return { accepted: true, part: part.name, ...out };
    }
    // A sale-year the house's own results hold is not overwritten by a workbook.
    const housed = new Set(
      (await runQuery(`SELECT DISTINCT sale_key, year FROM ${LOTS_TABLE} WHERE source IN (${HOUSE_SOURCES.map(() => "?").join(", ")})`, HOUSE_SOURCES)).map((r) => `${r.sale_key}|${r.year}`),
    );
    const keep = lines.filter((l) => !housed.has(`${l.sale_key}|${l.year}`));
    await upsertLots(runQuery, keep);
    await logImport(runQuery, { source: part.source ?? "seed", saleLabel: part.name, lots: keep.length, sold: keep.filter((l) => l.status === "sold").length, note: `seed part; ${lines.length - keep.length} held by a house feed` });
    return { accepted: true, part: part.name, rows: keep.length, skipped: lines.length - keep.length };
  }

  /**
   * A seed part taken in and loaded in the background, one part after
   * another: loading one takes longer than a request may stay open. The
   * outcome of each is in the status (seeds).
   */
  function queueSeed(buffer, { rebuild = false } = {}) {
    const sha = crypto.createHash("sha256").update(buffer).digest("hex");
    const part = manifest().parts.find((p) => p.sha256 === sha);
    if (!part) return { accepted: false, sha256: sha };
    const entry = { part: part.name, state: "queued", queuedAt: new Date().toISOString() };
    seeds.unshift(entry);
    seeds.splice(40);
    seedChain = seedChain.then(async () => {
      entry.state = "loading";
      try {
        Object.assign(entry, await acceptSeed(buffer), { state: "done", finishedAt: new Date().toISOString() });
      } catch (err) {
        Object.assign(entry, { state: "failed", error: err.message, finishedAt: new Date().toISOString() });
      }
      if (rebuild) await build().catch((err) => log.warn?.(`[sales] index not rebuilt: ${err.message}`));
    });
    return { accepted: true, queued: true, part: part.name };
  }

  /**
   * Vendors, buyers, lots and sales read off the index (sales/people.mjs), filtered by region, years, kind or sale.
   * Read-only, from the lots already in memory.
   */
  async function people({ view, key = null, region = null, from = null, to = null, type = null, sale = null, q = null, sire = null, vendor = null, buyer = null, page = 1, limit = 500, sort = "gross" } = {}) {
    const ix = await readyNow();
    const P = await import("./people.mjs");
    const lots = P.filterLots(ix.lots, { region, from, to, type, sale });
    if (view === "vendors" || view === "buyers") return { builtAt: ix.builtAt, ...P.partyTable(lots, { role: view === "vendors" ? "vendor" : "buyer", region, q, limit, sort }) };
    if (view === "vendor" || view === "buyer") return P.partyRecord(lots, key, { role: view, region });
    if (view === "lots") return { builtAt: ix.builtAt, ...P.lotPage(lots, { region, q, sire, vendor, buyer, page, limit }) };
    if (view === "sales") return { builtAt: ix.builtAt, rows: P.saleTable(lots) };
    throw new Error(`unknown view ${view}`);
  }

  /** Whether a long job is writing: the scheduled refreshes wait for the next run rather than write beside it. */
  const busy = () => Boolean(job);

  return {
    ensure, build, ready, busy, people, market, sires, sire, sireLots, dam, relations, runners, breeding, hit, pinhook, pinhookCohortPage, pinhookSire, commercialInputs, status, figures, manifest,
    importTattersalls, runTattersalls, refreshTattersalls, importArqana, runArqana, refreshArqana, importHouse, runHouse, refreshHouse, importLots,
    acceptSeed, queueSeed,
  };
}

export default { createSalesService, HINTS_TABLE, FEEDS, HOUSE_SOURCES };
